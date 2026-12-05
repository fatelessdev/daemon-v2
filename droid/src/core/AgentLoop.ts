import { createHash } from 'node:crypto';

import { TurnTrigger } from '@factory/common/llm';
import {
  DroidExecutionStatus,
  MissionV2SessionKind,
  REQUEST_INTERRUPTED_BY_SHUTDOWN_RESULT_TEXT,
  REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT,
} from '@factory/common/session';
import { SessionTitleAutoStage } from '@factory/common/session/summary';
import { TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT } from '@factory/common/sessionV2';
import { FileEditToolProfile, type Skill } from '@factory/common/settings';
import { NetworkFailureCause } from '@factory/droid-core/core/enums';
import { providerClosedAssistantTurn } from '@factory/droid-core/llms/client/chunk-processing';
import {
  PROXY_API_KEY_PLACEHOLDER,
  PROXY_UNREAD_SDK_HEADERS,
} from '@factory/droid-core/llms/client/constants';
import {
  RetryStrategy,
  StreamingContentBlockType,
} from '@factory/droid-core/llms/client/enums';
import { getMediaLimitReminder } from '@factory/droid-core/llms/client/image-limits';
import {
  createLlmClients,
  ModelInit,
} from '@factory/droid-core/llms/client/llmClients';
import { getProxyBaseURL } from '@factory/droid-core/llms/client/providerRouting';
import { StructuredOutputError } from '@factory/droid-core/llms/client/structured-output/errors';
import { buildFinalMessageStructuredOutputInstruction } from '@factory/droid-core/llms/client/structured-output/prompts';
import {
  classifyLlmFailureFacts,
  classifyNetworkFailureCause,
  extractEmptyResponseTelemetry,
  getAutoModelFallbackReason,
  getFactoryDisplayable402Body,
  isAuthenticationError,
  isContentModerationError,
  isContextLimitError,
  isDroidCoreSwapIneligible402Body,
  isFactoryManagedBillingOrAuthError,
  isFallbackCreditRejection,
  isNoActiveSubscription402Body,
  isOverloadedError,
  getReasoningEffortPolicyRejectionMessage,
  isProxyGateForbiddenError,
  isProxyInvalidModelError,
  isRequestTooLargeError,
  isThinkingSignatureError,
  isTimeoutError,
  isWorkstreamBudgetReached402Body,
  LLMContentModerationError,
  LLMContextLengthExceededError,
  LLMEmptyResponseError,
  LLMError,
  LLMOutputDegenerationError,
  LLMRequestTooLargeError,
} from '@factory/droid-core/llms/errors';
import { ExplicitHeadersAnthropic } from '@factory/droid-core/llms/provider/anthropic/client';
import { isLeasedCredentialFailure } from '@factory/droid-core/llms/provider/index';
import { ExplicitHeadersOpenAI } from '@factory/droid-core/llms/provider/openai/client';
import { LanguageModelFinishReason } from '@factory/droid-core/streaming/enums';
import { taskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  InterruptReason,
  MissionState,
  SessionNotificationType,
  StructuredOutputErrorCode,
  type AddUserMessageParams,
  type OutputFormat,
  type ToolStreamingUpdate,
  SessionTitleUpdateType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ApiProvider,
  BillingPool,
  ModelID,
  ModelProvider,
  type ReasoningEffort,
  type RouterID,
} from '@factory/droid-sdk-core/protocol/llm';
import { isMissionV2Lead } from '@factory/droid-sdk-core/protocol/session';
import {
  getStartedByTopLevelSessionId,
  SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST,
  SESSION_TAG_SEMANTIC_DIFF,
  type SessionOrigin,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import {
  ContentBlock,
  DocumentSource,
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  MessageContentBlockType,
  type MessageAuthor,
  type MessageMention,
  type MessageSender,
  MessageVisibility,
  SystemNoticeKind,
  TextBlock,
  ThinkingBlock,
  ToolResultBlock,
  ToolUseBlock,
  WORK_UPDATE_SENDER_KIND,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  getStopHookContinuationMessageId,
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_START_MISSION_RUN,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  logInfo,
  logWarn,
  logException,
  Metrics,
  Metric,
  runWithAttribution,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getAuthedUser,
  getCachedInferenceRegion,
  getCachedPrincipalKind,
} from '@factory/runtime/auth';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { isAbortError, raceWithAbort } from '@factory/utils/function';
import { withTimeout } from '@factory/utils/function/timeout';
import {
  approxTokensFromChars,
  DROID_CORE_CONTEXT_LIMIT_COMPACTION_MODEL,
  getLLMConfig,
  getLLMModel,
  isRouterModel,
  loggableModelRef,
  resolveFileEditToolProfile,
  resolveModelId,
} from '@factory/utils/llm';
import {
  normalizeScriptProgressContent,
  toolResultDisplayText,
  toolResultErrorMessage,
} from '@factory/utils/messages';
import {
  evaluateMissionAccess,
  ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE,
  WORKSTREAMS_ACCESS_UNVERIFIED_MESSAGE,
} from '@factory/utils/mission';
import { findCustomModel, isBedrockCustomModel } from '@factory/utils/models';
import { isModelAllowedInDeployment } from '@factory/utils/models/policy';
import {
  GENERATED_SESSION_SOURCES,
  getMissionV2SessionTagMetadata,
  getPullRequestReviewTitleFormatter,
  hasAutomationSessionTag,
  hasMissionV2SessionTag,
  hasRemoteDelegationsSessionTag,
  hasSubagentSessionTag,
  isMissionV2LedgerOn,
  isMissionV2ToolMessagingOn,
  isSessionPlaceholderTitle,
  isSessionTurnUserMessage,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';
import { commitAgentMentions } from '@factory/utils/text';

import {
  catalogLedgerOf,
  isUnifiedToolsDeltaReminder,
  isUnifiedToolsReminder,
  planUnifiedCatalogAnnouncement,
} from '@/agent/deferredTools';
import { createDoSendFunction } from '@/agent/messaging';
import {
  getActiveModelRegistryProvider,
  getQuietTurnReminder,
  usesClaudeProgressUpdateCadence,
} from '@/agent/progressUpdateCadence';
import {
  assembleContextMessageContent,
  assembleRequestHistory,
  findLatestOpenFileReminderAfterSummary,
  historyContainsCurrentDateReminderAfterSummary,
  historyContainsReminderAfterSummary,
  historyEndsWithLlmOnlyText,
  messageContainsText,
  messageTextMatches,
  projectRetainedSkillsReminders,
  stripMessageAttributionHeaders,
} from '@/agent/requestAssembly';
import {
  canModelCallTool,
  getAdvertisableSkills,
  sessionToolPredicate,
} from '@/agent/tools';
import {
  addTurnContributors,
  getTurnToolContext,
  openTurnToolContext,
  retireTurnCapture,
} from '@/agent/turnContext';
import type {
  AdvertisedMcpTools,
  ApprovedSpecNewSessionPayload,
  UsageTurnAttribution,
} from '@/agent/types';
import { resolveUsageTurnAttribution } from '@/agent/usageTurnAttribution';
import { getClientRequestAttribution } from '@/api/config';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { ABORT_NOTICE_TEXT } from '@/components/chat/constants';
import { ERROR_PREFIX, HOOK_CONTEXT_EVENTS } from '@/constants/constants';
import { getSessionController } from '@/controllers/SessionController';
import {
  compressTriggerFromEnv,
  isContextMeterEnabled,
} from '@/core/compressArms';
import {
  ACTIVE_SUBAGENTS_REMINDER_MESSAGE_ID_PREFIX,
  APP_OPEN_FILE_MAX_PATH_LENGTH,
  BACKGROUND_EXECUTES_REMINDER_MESSAGE_ID_PREFIX,
  LATE_TOOL_CATALOG_SOURCES,
  QUEUED_MESSAGES_AT_TURN_END_CONTINUATION,
  REASONING_DISCARDED_NUDGE,
  RUNNING_SCRIPTS_REMINDER_MESSAGE_ID_PREFIX,
  TOOL_CATALOG_SETTLED_REMINDER,
} from '@/core/constants';
import {
  CompactionReason,
  CompressTrigger,
  EndOfTurnContinuationAction,
  LateToolCatalogFollowUpOutcome,
  StoppedPromptDisposition,
} from '@/core/enums';
import {
  SubmittedMessageNotSavedError,
  SubmittedMessageTooLargeError,
  SubmittedPromptRefusedError,
  TurnRecordNotSavedError,
  type SubmittedMessageRefusedError,
} from '@/core/errors';
import { getExecutionPolicy } from '@/core/executionPolicy';
import {
  addedToolNames,
  addsToolNames,
  armLateToolCatalogWake,
  armedLateToolCatalogWake,
  lateToolCatalogFollowUpOutcome,
  lateToolCatalogSettlement,
  lateToolCatalogToolNamesNow,
  lateToolCatalogTurnId,
  recordLateToolCatalogFollowUp,
  sameToolNames,
  takeLateToolCatalogWake,
  wakeForSettledToolCatalog,
} from '@/core/lateToolCatalogWake';
import {
  beginSessionCompression,
  contextLimitCompactionFailureReason,
  contextMeterReminder,
  dropPendingSessionCompressRequests,
  endSessionCompression,
  planCompressionBoundary,
  recordContextUsage,
  restartSessionCompressAccrual,
  sessionCompressAcknowledgement,
  thresholdCompaction,
} from '@/core/sessionCompress';
import {
  buildSpecModeReminder,
  latestSpecModeInstruction,
  SPEC_MODE_EXIT_INSTRUCTION,
  specModeInstructionMessageId,
} from '@/core/specModeReminder';
import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import {
  buildStaleTodoReminder,
  buildTodoCompletionReminder,
  buildTodoWriteSuggestion,
  countToolCallsSinceLastTodoWrite,
  hasPendingTodos,
  isExemptFromTodoNudges,
  isTodoPlanFreshlyUpdated,
  shouldSendStaleTodoReminder,
  shouldSendTodoCompletionReminder,
  shouldSuggestTodoWrite,
} from '@/core/todoReminders';
import { ToolExecutor } from '@/core/ToolExecutor';
import type {
  AgentLoopParams,
  CompressionTrigger,
  LateToolCatalogSettlement,
  LateToolCatalogSource,
  LateToolCatalogToolNames,
  LateToolCatalogWakeTurn,
  PromptSubmitAdmission,
  ResumablePendingToolItem,
  SettledToolCall,
  TokenLimitChoice,
  ToolErrorOptions,
  ToolUseItem,
} from '@/core/types';
import {
  buildUserMessageContentWithAttachedImageReminder,
  injectQueuedUserMessages,
  isUserRequest,
} from '@/core/userMessageInjection';
import {
  decideUserPromptSubmit,
  skipsPromptSubmitHooks,
  stoppedPromptDisposition,
} from '@/core/userPromptSubmit';
import { getRuntimeAuthConfig } from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  buildMcpAuthRequiredServerNames,
  buildMcpReadinessRecoveryContext,
  computeMcpAuthStateFingerprint,
  isMcpStatusWarningOwed,
  planMcpAuthReminder,
} from '@/exec/mcpStatusHandler';
import type { McpStatusWarning } from '@/exec/types';
import {
  capOutputTokensToModelWindow,
  claimOpaqueContextOverflowRetry,
  compactAfterContextLimit as compactConversation,
  estimateMessageInputTokens,
  estimateRequestInputTokens,
  isOverModelInputWindow,
  resolveSummarySuffixStart,
} from '@/hooks/compaction/CompactionManager';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import {
  findRequestWriter,
  isAnchoredAtLastMessage,
  persistSignatureRecoveryBoundary,
  serializeAndPersistForProviderSwitch,
  splitProviderSwitchHistoryForActiveTurn,
} from '@/hooks/compaction/providerSwitchUtils';
import { createSummarizer } from '@/hooks/compaction/Summarizer';
import {
  loadLastSummaryMetas,
  prepareCompactionSummary,
} from '@/hooks/compaction/summaryMeta';
import type { LastSummaryMeta, SummarizeFn } from '@/hooks/compaction/types';
import {
  IDENTICAL_TOOL_CALL_NUDGE_THRESHOLD,
  MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS,
  MAX_CONSECUTIVE_IDENTICAL_WAIT_FOR_SCRIPT_CALLS,
  MAX_CONSECUTIVE_NO_OUTPUT_TURNS,
  MAX_OUTPUT_DEGENERATION_RESAMPLES_PER_RUN,
  TODO_STALE_THRESHOLD,
  TODO_WRITE_NOT_CALLED_REMINDER_LEAD,
  TODO_WRITE_SUGGEST_THRESHOLD,
} from '@/hooks/constants';
import { AgentStatusState, HookEventName, MessageRole } from '@/hooks/enums';
import { HookStopError } from '@/hooks/errors';
import {
  previewSessionOutputStylePrompt,
  resolveSessionOutputStylePrompt,
} from '@/hooks/outputStyles';
import {
  AgentState,
  HistoryMessage,
  StateAction,
  ToolExecutionResult,
  ToolResultContent,
} from '@/hooks/types';
import { getI18n, loadUserLocale } from '@/i18n';
import {
  getManagedLlmProxyUrls,
  getManagedLlmTransport,
} from '@/llm-proxy/utils';
import { isModelAllowed } from '@/models/availability';
import {
  getModelDisplayName,
  getTuiModelConfig,
  getTuiModelDisplayInfo,
  predictModelSwitchEffects,
} from '@/models/config';
import { getFactoryRouterCandidateInputWindows } from '@/models/factoryRouterAvailability';
import {
  isFusionContextSession,
  isFusionHelperSession,
} from '@/models/fusionSidekick';
import { buildCliModelRoutingDeps } from '@/models/modelRoutingDeps';
import { buildDeferredScriptToolReminder } from '@/repl/bridge';
import {
  formatRunningScriptsReminder,
  getScriptStoppedForDirectToolsNoticeText,
  scriptsSummarizedAway,
} from '@/repl/ScriptRunPolicy';
import { getScriptRunsIfStarted } from '@/repl/ScriptRuns';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { getToolExecutionModeTransitionText } from '@/repl/toolExecutionMode';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getDiskAdmission } from '@/runtime/agent/DiskAdmission';
import { DiskAdmissionRefusedError } from '@/runtime/agent/errors';
import {
  createAgentMentionRosterReader,
  notifyAgentMessageMentions,
  planSessionMembersNote,
  readAnnouncedMentionRoster,
} from '@/services/agentMessageMentions';
import { QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX } from '@/services/askUser/constants';
import {
  isAskUserAnswerRecord,
  takeQueuedAskUserCompactionReminder,
} from '@/services/askUser/queuedAskUser';
import { formatRunningBackgroundExecutesReminder } from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import type { SideChatPrefixSnapshot } from '@/services/btw/types';
import {
  getConversationStateManager,
  getResumablePendingToolItems,
} from '@/services/ConversationStateManager';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { announcedScriptToolDeclarations } from '@/services/deferredTools/reconstructLoadedTools';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { TokenLimitAction } from '@/services/enums';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getFileTimestampTracker } from '@/services/FileTimestampTracker';
import {
  blockedSubmissionNotice,
  convertAutonomyModeToPermissionMode,
  emitNotificationHook,
  executeHooksWithDisplay,
} from '@/services/hook-utils';
import {
  createLLMStreamingCore,
  isUnifiedCatalogTurnActive,
  offeredToolNamesOfRequest,
  prepareDeferredToolsForTurn,
} from '@/services/llmStreamingClient';
import { setChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import { getLocalSignalsService } from '@/services/LocalSignalsService';
import { getLocalMachineName } from '@/services/machines/utils';
import { McpServiceEventType } from '@/services/mcp/enums';
import { getMcpServiceIfCreated } from '@/services/mcp/McpService';
import { convertStreamingBlocksToContentBlocks } from '@/services/message-converters';
import { planMessageReactionNote } from '@/services/messageReactionNote';
import { getActiveMigrationRecord } from '@/services/migration/store';
import {
  collectNewWorkerHandoffs,
  markWorkerHandoffsReviewed,
} from '@/services/mission/handoffs';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import {
  completeMissionAtOrchestratorTurnEnd,
  pauseMissionRunner,
} from '@/services/mission/missionRunnerOperations';
import {
  assertMissionV2Access,
  assertSharedWorkstreamAllowed,
  assertWorkstreamReachableHere,
  isMissionsV2SharedContextEnabled,
  isWorkstreamDocCollabM2Enabled,
} from '@/services/mission/missionV2Access';
import {
  findLatestMissionMachinesNoticeKey,
  findLatestWorkstreamTitleNoticeKey,
  getMissionOrchestratorMachineName,
  getMissionPausedReminder,
  missionMachinesStateKey,
  planMissionMachinesNotice,
  planWorkstreamTitleNotice,
} from '@/services/mission/prompts';
import {
  isDelegatedTurnExitSession,
  isMissionOrchestratorSession,
  isMissionWorkerSession,
} from '@/services/mission/sessionTags';
import type { ArtifactLayoutMarker } from '@/services/mission/types';
import {
  persistMissionAgentRenameReminder,
  startMissionAgentRenameCheck,
} from '@/services/mission-v2/agentTitles';
import { SpawnAgentTaskIdMode } from '@/services/mission-v2/enums';
import { canStartAgentsOnFreshComputer } from '@/services/mission-v2/machines';
import {
  getMessageReminders,
  getRequestChatThreads,
  getWorkstreamDocsReminder,
  getWorkstreamTasksReminder,
  isLedgerMessageReminder,
  LEDGER_MESSAGE_REMINDER,
  MESSAGE_USER_REMINDER,
  owesMessageUserReminder,
} from '@/services/mission-v2/messages';
import { getMissionMachineRemovalEnforcer } from '@/services/mission-v2/removal';
import { isTopLevelSessionAgent } from '@/services/mission-v2/session';
import { getSpawnAgentTaskIdMode } from '@/services/mission-v2/tasks';
import {
  omitsWorkstreamExtras,
  readHackbotLeadRosterReminder,
} from '@/services/mission-v2/profile';
import { takePendingPreCompactReminder } from '@/hooks/compaction/CompactionManager';
import {
  abortActiveModelInit,
  prewarmModelConnection,
} from '@/services/modelInit';
import {
  releaseIdlePromptCachePrefix,
  usesOneHourConversationCache,
} from '@/services/promptCacheLifetime';
import { anchorSummaryInRequestHistory } from '@/services/requestHistory';
import { getSessionService } from '@/services/SessionService';
import { generateAndUpdateSessionTitle } from '@/services/SessionTitleGenerator';
import { getSettingsService } from '@/services/SettingsService';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import {
  findLatestSharedFolderNoticeKey,
  isReadableSharedFolder,
} from '@/services/space-sync/guidance';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  formatActiveSubagentsReminder,
  markPendingCompactionRosterAnnouncement,
  readUnfinishedSubagents,
  takePendingCompactionRosterAnnouncement,
} from '@/services/task-invocations/compactionContext';
import { getTaskTimeLimitReminder } from '@/services/task-invocations/timeLimit';
import {
  type BillingLimitsFetchResult,
  deriveOveragePreferenceStatus,
  fetchBillingLimitsRaw,
  handleTokenLimitAction,
} from '@/services/TokenLimitService';
import {
  type AppendMessageToSessionResult,
  DroidSession,
} from '@/services/types';
import {
  deriveShownSkillEntries,
  formatAvailableSkillsReminder,
  planSkillsAnnouncement,
} from '@/skills/availableSkillsReminder';
import { getAllSkills } from '@/skills/builtin';
import { skillReminderPriority } from '@/skills/skillListingRenderer';
import {
  ensureTurnStarted,
  startAgentIteration,
  startMessagePreparation,
  startToolSequence,
  startTurnWrapUp,
  withTurnWrapUpStep,
  withTurnInitializationStep,
} from '@/telemetry/agent/AgentTelemetry';
import {
  AgentInitializationStep,
  AgentPhaseOutcome,
  AgentTurnEnding,
  AgentWrapUpStep,
  AgentTurnKind,
  StopHookDecision,
} from '@/telemetry/agent/enums';
import type { AgentTurnExit } from '@/telemetry/agent/types';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { buildAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import { getDeferredToolsForSearch } from '@/tools/executors/client/tool-search-cli';
import { ImageAttachment } from '@/types/types';
import type {
  BatchToolConfirmationDetails,
  QueuedUserMessageRunParams,
  UserMessageContentBlock,
} from '@/types/types';
import {
  extractAgentErrorType,
  logAgentException,
} from '@/utils/agentErrorLogger';
import {
  classifyAgentTurnCompletionReason,
  classifyAgentTurnUsageLimit,
} from '@/utils/agentTurnCompletion';
import { selectByokErrorMessage } from '@/utils/byokErrorMessage';
import {
  getByokUnmappedModelNotice,
  validateByokProviderConfig,
} from '@/utils/byokValidation';
import { getVisibleAssistantOutput } from '@/utils/cleanMessage';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  ENVIRONMENT_REFRESH_NOTICE,
  STANDARD_RESTORE_BILLING_TIMEOUT_MS,
  UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT,
} from '@/utils/constants';
import {
  computeLastCallCompactionTokens,
  computeWithheldContextTokens,
} from '@/utils/contextUsage';
import {
  hasPendingStandardRestore,
  resolveDroidCoreOverageSnapshot,
  reconcileDroidCoreRouting,
  routeExhaustedTurnToDroidCore,
  swapEligibleModelsToDroidCore,
} from '@/utils/droidCoreOverageRouting';
import {
  acknowledgePluginSetupReminder,
  acknowledgeDynamicDiscoveryReminder,
  DynamicContextDiscovery,
  prepareDynamicDiscoveryReminder,
  preparePluginSetupReminder,
  formatUntrustedFolderNotice,
} from '@/utils/dynamicContextDiscovery';
import { OpenFileReminderSource } from '@/utils/enums';
import { stoppedToolResultText } from '@/utils/error-messages';
import {
  ghosttyProgressClear,
  ghosttyProgressMarkError,
  ghosttyProgressStartIndeterminate,
} from '@/utils/ghosttyProgress';
import { HarnessReminder } from '@/utils/messages/enums';
import {
  buildCompactionNotice,
  buildLlmOnlyContextRow,
  buildLlmOnlyReminder,
  buildSystemNotice,
  persistCompactionSessionStartContext,
  persistLlmOnlyReminder,
  persistSystem as persistSystemHelper,
  persistThenPublish,
  persistTurnRow,
  persistUnrunToolSettlementsInBackground,
  showUnstoredSystemNotice,
} from '@/utils/messages/persistSystem';
import {
  planHookContextRowId,
  planPromptOwnedRowId,
  promptContextMessageId,
} from '@/utils/messageUtils';
import { resolveActiveSessionModel } from '@/utils/modelResolution';
import {
  buildReasoningEffortDisabledNotice,
  lowerReasoningEffortForModel,
  resolveActiveModel,
  resolveReasoningEffortForTurn,
  resolveTurnModelContext,
} from '@/utils/modelUtils';
import { isFactoryUsageLimitFailure } from '@/utils/modelValidation';
import { applyOutputTransforms } from '@/utils/outputTransform';
import { ensureProviderLocks } from '@/utils/providerLocking';
import {
  hasVisibleUserMessage,
  isVisibleUserMessage,
} from '@/utils/sessionTitleSource';
import { signalUnrecoverable402ToMission } from '@/utils/signalUnrecoverable402ToMission';
import {
  buildStructuredOutputRetryMessage,
  validateStructuredOutputText,
} from '@/utils/structuredOutput';
import { planUpgradeNudge } from '@/utils/stuckPhraseDetector';
import {
  formatBtwForkReminder,
  formatSystemReminder,
  formatWorkspaceStateReminder,
  getModelSwitchReminder,
  getSystemInfo,
  isStandaloneSystemInfoReminder,
  forgetSessionPersonalInstructions,
  prefetchSystemInfo,
  resolveSessionPersonalInstructions,
  snapshotNamesWorkingDirectory,
} from '@/utils/systemInfo';
import {
  formatIdeContextMessage,
  formatCurrentDateReminder,
  formatHookStopReminder,
  formatWorktreeReminder,
  lastReminderTextMatching,
  planFileChangeReminder,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';
import { buildTaggedPathReminderBlocks } from '@/utils/tagged-files';
import { isTodoWriteEnabledForSession } from '@/utils/toolAvailability';
import type {
  DroidCoreOverageSnapshot,
  ResolvedReasoningEffort,
  SystemNoticeVisibility,
} from '@/utils/types';
import { SystemInfo } from '@/utils/types';
import { deriveUiRenderCutoffMessageId } from '@/utils/uiRenderCutoff';
import { generateUUID } from '@/utils/uuid';

import type Anthropic from '@anthropic-ai/sdk';
import type { RefusalPin } from '@factory/common/session/settings';
import type {
  LlmClients,
  StreamingResult,
} from '@factory/droid-core/llms/client/types';

// ─── Utility functions (moved from useAgent.ts) ───────────────────────

function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === MessageContentBlockType.ToolUse;
}

function getNetworkErrorKey(cause: NetworkFailureCause): string {
  switch (cause) {
    case NetworkFailureCause.Firewall:
      return 'errors:agent.networkFirewallError';
    case NetworkFailureCause.Tls:
      return 'errors:agent.networkTlsCertificateError';
    case NetworkFailureCause.Dns:
    case NetworkFailureCause.Connect:
      return 'errors:agent.networkConnectionError';
    default:
      return assertNever(cause);
  }
}

function isToolResultBlock(block: ContentBlock): block is ToolResultBlock {
  return block.type === MessageContentBlockType.ToolResult;
}

function safeStringifyLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Cheap char estimate for a single content block used only by the outbound
 * request diagnostic log. Runs on every send, so it reads string `.length`
 * fields directly (never materializing base64 `image`/`document` data) and
 * only falls back to `JSON.stringify` for small/unknown shapes.
 */
function estimateContentBlockChars(block: unknown): number {
  if (block === null || typeof block !== 'object') {
    return typeof block === 'string' ? block.length : 0;
  }
  const b = block as Record<string, unknown>;
  switch (b.type) {
    case 'text':
      return typeof b.text === 'string' ? b.text.length : 0;
    case 'thinking':
      return (
        (typeof b.thinking === 'string' ? b.thinking.length : 0) +
        (typeof b.signature === 'string' ? b.signature.length : 0)
      );
    case 'redacted_thinking':
      return typeof b.data === 'string' ? b.data.length : 0;
    case 'image':
    case 'document': {
      const source =
        typeof b.source === 'object' && b.source !== null
          ? (b.source as Record<string, unknown>)
          : undefined;
      return typeof source?.data === 'string' ? source.data.length : 0;
    }
    case 'tool_use':
      return (
        (typeof b.name === 'string' ? b.name.length : 0) +
        safeStringifyLength(b.input)
      );
    case 'tool_result': {
      const content = b.content;
      if (typeof content === 'string') return content.length;
      if (Array.isArray(content)) {
        let sum = 0;
        for (const sub of content) sum += estimateContentBlockChars(sub);
        return sum;
      }
      return safeStringifyLength(content);
    }
    default:
      return safeStringifyLength(b);
  }
}

function isUnifiedCatalogReminder(reminder: string): boolean {
  return (
    isUnifiedToolsReminder(reminder) ||
    (reminder === '' && isUnifiedCatalogTurnActive())
  );
}

const INCOMPLETE_RESPONSE_NUDGE =
  'Your previous response ended before completion. Continue where you left off.';

/**
 * Model-facing notice for a refusal the refusal ladder could not recover.
 * Neutral on purpose: it states what happened without steering the model.
 */
const REFUSAL_CONTINUE_REMINDER =
  'The model provider failed to complete the previous request. Continue with the task.';

/**
 * Continuations allowed in one agent run. Each continuation replays the
 * history the provider just refused, so when the trigger stays in that history
 * every later step pays for another refused streak; the cap bounds that cost.
 */
const MAX_REFUSAL_CONTINUATIONS_PER_RUN = 2;

/** Context-limit compactions allowed between two successful sends. */
const MAX_CONTEXT_LIMIT_COMPACTIONS = 2;

/**
 * Plans of a machines notice per request when machine edits keep landing
 * during its repository reads; the next request plans again.
 */
const MISSION_MACHINES_NOTICE_PLAN_ATTEMPTS = 3;

/**
 * Provider refusal categories (Anthropic `stop_details.category`) that end
 * the turn once the ladder is spent, instead of continuing past the refusal.
 * `bio` and `general_harms` are usage-policy blocks, and `frontier_llm`
 * (building competing models) is barred by the commercial terms; `bio` and
 * `frontier_llm` are billed even when refused before any output. Continuing
 * would only pay for another refusal. `cyber`, `reasoning_extraction` and
 * uncategorized refusals continue.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
 */
const TERMINAL_REFUSAL_CATEGORIES: ReadonlySet<string> = new Set([
  'bio',
  'general_harms',
  'frontier_llm',
]);

function isTerminalRefusal(error: unknown): boolean {
  return (
    error instanceof LLMContentModerationError &&
    error.refusalCategory !== undefined &&
    TERMINAL_REFUSAL_CATEGORIES.has(error.refusalCategory)
  );
}

type RefusalOutcome = 'resampled' | 'retried' | 'continued' | 'ended';

/** A catalog snapshot with the reminder that lists it and the mode it lists it for. */
type PreparedDeferredTools = Awaited<
  ReturnType<typeof prepareDeferredToolsForTurn>
>;

function recordRefusalOutcome(
  outcome: RefusalOutcome,
  modelId: string,
  error: unknown
): void {
  const refusalCategory =
    error instanceof LLMContentModerationError
      ? error.refusalCategory
      : undefined;
  Metrics.addToCounter(Metric.AGENT_REFUSAL_OUTCOME_COUNT, 1, {
    outcome,
    modelId: loggableModelRef(modelId),
    ...(refusalCategory ? { refusalCategory } : {}),
  });
}

function shouldContinueFromIncompleteStop(
  stopReason: LanguageModelFinishReason | undefined
): boolean {
  return (
    stopReason === LanguageModelFinishReason.Length ||
    stopReason === LanguageModelFinishReason.PauseTurn ||
    stopReason === LanguageModelFinishReason.ModelContextWindowExceeded
  );
}

/**
 * Model to retry a declined turn on, or null to surface the refusal.
 *
 * Prefers the model the provider named. Anthropic sets `recommended_model` only
 * when its own server-side chain could not run (the fallback model was
 * rate-limited or overloaded), which is precisely the case where a direct retry
 * is likely to succeed. Otherwise walks the registry's `refusalFallbackModels`
 * in order — the same chain the provider would have run had it been able to,
 * which is what covers the providers that never receive it: Bedrock, Vertex
 * and BYOK.
 *
 * The candidate must still pass the same availability, region, feature-flag and
 * organization-policy checks as any other model, so a refusal can never be used
 * to route a turn to a model the organization has blocked.
 */
function resolveRefusalRetryModel(args: {
  currentModelId: string;
  error: unknown;
}): string | null {
  const { currentModelId, error } = args;
  const refusal =
    error instanceof LLMContentModerationError ? error : undefined;
  const recommended = refusal?.recommendedModel;
  const registryModelId = resolveModelId(currentModelId);
  const configured = registryModelId
    ? getLLMConfig({ modelId: registryModelId }).refusalFallbackModels
    : undefined;

  // The provider's own chain may already have tried the model we would pick;
  // re-asking it for the same content would just decline again.
  const alreadyAttempted = new Set([
    currentModelId,
    ...(refusal?.attemptedModels ?? []),
  ]);

  for (const candidate of [recommended, ...(configured ?? [])]) {
    if (!candidate) continue;
    if (alreadyAttempted.has(candidate)) continue;
    if (!isModelAllowed(candidate)) {
      logInfo('[Agent] Skipping refusal retry model the org cannot use', {
        modelId: currentModelId,
        fallbackModelId: candidate,
      });
      continue;
    }
    return candidate;
  }
  return null;
}

export function getContextLimitCompactionFallbackModel(
  modelId: string
): string | undefined {
  if (modelId === DROID_CORE_CONTEXT_LIMIT_COMPACTION_MODEL) {
    return undefined;
  }

  try {
    return getLLMConfig({ modelId: modelId as ModelID }).billingPool ===
      BillingPool.Core
      ? DROID_CORE_CONTEXT_LIMIT_COMPACTION_MODEL
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stable signature of a turn's tool calls (name + input), used to detect a
 * model stuck re-emitting a byte-identical tool call. Ignores the tool-use id
 * (which may or may not be regenerated) so only the semantic call is compared.
 * Returns null when there are no tool calls or the input can't be serialized,
 * so an unknown turn never counts toward the repeat cap (no false positives).
 */
function computeToolCallSignature(
  toolUses: readonly { name: string; input: unknown }[]
): string | null {
  if (toolUses.length === 0) return null;
  try {
    return JSON.stringify(
      toolUses.map((toolUse) => ({ name: toolUse.name, input: toolUse.input }))
    );
  } catch {
    return null;
  }
}

/**
 * The result signature of a turn whose every call was refused before the
 * user saw it (`modelOnly`). The user sees nothing of such a turn, so turns
 * of them count as repeats whatever their inputs and refusal reasons.
 */
const HIDDEN_REFUSALS_SIGNATURE = 'hidden-refusals';

/**
 * After how many byte-identical turns of these tool calls the run stops, and
 * on which one the model is nudged to change course (never when undefined).
 * A turn of hidden refusals gets no nudge: each refusal already tells the
 * model what to fix.
 */
function getIdenticalToolCallPolicy(
  toolUses: readonly { name: string }[],
  hiddenRefusals: boolean
): {
  stopAt: number;
  nudgeAt: number | undefined;
} {
  if (hiddenRefusals) {
    return { stopAt: MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS, nudgeAt: undefined };
  }
  const onlyWaitsForScript =
    toolUses.length > 0 &&
    toolUses.every((toolUse) => toolUse.name === TOOL_LLM_ID_WAIT_FOR_SCRIPT);
  return onlyWaitsForScript
    ? {
        stopAt: MAX_CONSECUTIVE_IDENTICAL_WAIT_FOR_SCRIPT_CALLS,
        nudgeAt: undefined,
      }
    : {
        stopAt: MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS,
        nudgeAt: IDENTICAL_TOOL_CALL_NUDGE_THRESHOLD,
      };
}

/**
 * Stable fingerprint of the model-visible parts of a turn's tool results.
 * Tool-use IDs are intentionally excluded because providers regenerate them
 * even when a model repeats the same semantic call. A fixed-size digest avoids
 * retaining a second copy of potentially large tool output in the agent loop.
 */
function computeToolResultSignature(
  toolUses: readonly Pick<ToolUseItem, 'id' | 'name' | 'inputParseFailure'>[],
  toolResults: readonly Pick<
    ToolExecutionResult,
    'toolUseId' | 'content' | 'isError' | 'modelOnly'
  >[]
): string | null {
  try {
    const hash = createHash('sha256');
    const resultByToolUseId = new Map(
      toolResults.map((result) => [result.toolUseId, result])
    );
    if (
      toolUses.length > 0 &&
      toolUses.every((toolUse) => resultByToolUseId.get(toolUse.id)?.modelOnly)
    ) {
      return HIDDEN_REFUSALS_SIGNATURE;
    }
    for (const toolUse of toolUses) {
      const result = resultByToolUseId.get(toolUse.id);
      if (!result) {
        hash.update('missing;');
        continue;
      }
      if (toolUse.inputParseFailure) {
        // The rejection quotes the argument length, which differs between
        // resends of the same broken call; hash only the kind so those resends
        // still reach the repeat stop.
        hash.update(`unparsed:${toolUse.inputParseFailure.kind};`);
        continue;
      }

      const content = normalizeScriptProgressContent({
        toolUse,
        content: result.content,
      });
      hash.update(result.isError === true ? 'error;' : 'success;');
      if (typeof content === 'string') {
        hash.update(`string:${Buffer.byteLength(content)};`);
        hash.update(content);
        continue;
      }

      hash.update(`blocks:${content.length};`);
      for (const { id: _contentBlockId, ...contentBlock } of content) {
        const serializedBlock = JSON.stringify(contentBlock);
        hash.update(`block:${Buffer.byteLength(serializedBlock)};`);
        hash.update(serializedBlock);
      }
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/**
 * Walks back conversation history to check if the last StartMissionRun tool_use
 * was cancelled. Returns true if the most recent StartMissionRun's tool_result
 * is an error (indicating cancellation / pause).
 */
function wasLastStartMissionRunCancelled(
  conversationHistory: FactoryDroidMessage[]
): boolean {
  // Walk backwards to find the most recent StartMissionRun tool_use
  let startMissionRunToolUseId: string | null = null;

  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    const msg = conversationHistory[i];
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (let j = msg.content.length - 1; j >= 0; j--) {
        const block = msg.content[j];
        if (
          isToolUseBlock(block) &&
          block.name === TOOL_LLM_ID_START_MISSION_RUN
        ) {
          startMissionRunToolUseId = block.id;
          break;
        }
      }
      if (startMissionRunToolUseId) break;
    }
  }

  if (!startMissionRunToolUseId) return false;

  // Find the corresponding tool_result
  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    const msg = conversationHistory[i];
    if (msg.role === 'tool' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (
          isToolResultBlock(block) &&
          block.toolUseId === startMissionRunToolUseId
        ) {
          return block.isError === true;
        }
      }
    }
  }

  return false;
}

function formatImportedPathsSummary(importedPaths: string[]): string {
  if (importedPaths.length === 0) {
    return '';
  }

  const visiblePaths = importedPaths
    .slice(0, 5)
    .map((artifactPath) => `\`${artifactPath}\``);
  const hiddenCount = importedPaths.length - visiblePaths.length;

  return ` Imported artifacts: ${visiblePaths.join(', ')}${hiddenCount > 0 ? `, and ${hiddenCount} more` : ''}.`;
}

function buildCanonicalArtifactLayoutNotice(params: {
  marker: ArtifactLayoutMarker;
  missionDir: string;
}): string {
  const { marker, missionDir } = params;
  const importedPathsSummary = formatImportedPathsSummary(marker.importedPaths);

  if (marker.ambiguousSkillNames.length > 0) {
    const ambiguousSkills = marker.ambiguousSkillNames
      .map((skillName: string) => `\`${skillName}\``)
      .join(', ');

    return `LEGACY MISSION MIGRATION: Legacy repo-root \`.factory\` mission artifacts were imported into ${missionDir}. Some legacy skills could not be auto-imported because their names were ambiguous: ${ambiguousSkills}. Treat ${missionDir} as canonical for migrated artifacts and resolve those skill references before resuming work.${importedPathsSummary}`;
  }

  return `LEGACY MISSION MIGRATION: This mission was created before the current artifact layout. Legacy repo-root \`.factory\` mission artifacts were imported into ${missionDir}. ${missionDir} is now the canonical location for mission artifacts. Do not edit repo-root \`.factory\` copies.${importedPathsSummary}`;
}

/**
 * Fallback for providers that don't emit contentBlocks (index-based interleaved tracking).
 * Builds content blocks from the flat streamingResult fields in legacy order:
 * thinking -> text -> tool_use.
 */
export function buildFallbackContentBlocks(
  streamingResult: StreamingResult,
  modelProvider: ModelProvider
): ContentBlock[] {
  const content: ContentBlock[] = [];

  if (streamingResult.thinkingContent) {
    const thinkingBlock: ThinkingBlock = {
      type: MessageContentBlockType.Thinking,
      thinking: streamingResult.thinkingContent,
      signature: streamingResult.thinkingSignature || '',
      signatureProvider: modelProvider,
    };
    content.push(thinkingBlock);
  }

  if (streamingResult.content.trim()) {
    content.push({
      type: MessageContentBlockType.Text,
      text: streamingResult.content.trim(),
    });
  }

  for (const toolUse of streamingResult.toolUses) {
    const toolUseBlock: ToolUseBlock = {
      type: MessageContentBlockType.ToolUse,
      id: toolUse.id,
      name: toolUse.name,
      input: toolUse.input,
      ...(toolUse.thoughtSignature && {
        thoughtSignature: toolUse.thoughtSignature,
      }),
      ...(toolUse.namespace && { namespace: toolUse.namespace }),
    };
    content.push(toolUseBlock);
  }

  return content;
}

function emitToolStreamingUpdate({
  toolId,
  toolName,
  update,
}: {
  toolId: string;
  toolName: string;
  update: ToolStreamingUpdate;
}): void {
  const sessionId = getSessionService().getCurrentSessionId();
  if (sessionId) {
    agentEventBus.emit(AgentEvent.ToolStreamingUpdate, {
      id: toolId,
      name: toolName,
      update,
      sessionId,
    });
  }
}

// ─── AgentLoop Class ──────────────────────────────────────────────────

/**
 * Reasoning levels taken off the selected effort after thinking-only length
 * stops, for the model and selected effort they were taken from.
 * `announcedLevels` is how many of them the user has been told about. A step
 * is announced once, after the first completed response to a request sent at
 * it. A step no response was received for stays pending (the no-output cap
 * ended the run, or the request failed before or during the send); a user
 * request clears the record, pending steps included.
 */
type ReasoningEffortStepDown = {
  modelId: string;
  selectedEffort: ReasoningEffort;
  levels: number;
  announcedLevels: number;
};

// Keyed by session rather than held on the loop: exec and daemon hosts dispose
// the loop after every turn, and the loop-generated turns that follow (catalog
// wakes, background completions, resumes) must still see the lowered effort.
const reasoningEffortStepDowns = new Map<string, ReasoningEffortStepDown>();

/**
 * Run state a loop-generated continuation (stop hook, end-of-turn) carries
 * into its recursion, which is still the same user turn. Its presence also
 * marks that run as the loop's own rather than a new user message.
 */
type TurnContinuation = {
  /** The one tool-catalog request a user turn may earn is already spent. */
  catalogContinuationSpent: boolean;
  /** This run answers a Stop hook's block. */
  stopHookActive: boolean;
  /** The origin the continued turn reports with its usage, which this run keeps. */
  usageTurnAttribution: UsageTurnAttribution | undefined;
};

type UserMessageRunParams = {
  message: string;
  content?: UserMessageContentBlock[];
  images?: ImageAttachment[];
  additionalContentBlocks?: TextBlock[];
  files?: DocumentSource[];
  hookContext?: string;
  messageId?: string;
  /** An end-of-loop queued message whose outcome belongs to the host turn. */
  coalesced?: boolean;
  providerRoutingTurnId?: string;
  requestId?: string;
  role?: string;
  visibility?: string;
  userMessageSource?: SessionOrigin;
  sender?: MessageSender;
  author?: MessageAuthor;
  mentions?: MessageMention[];
  docCommentThread?: AddUserMessageParams['docCommentThread'];
  replyTo?: string[];
  outputFormat?: OutputFormat;
  structuredOutputObligation?: StructuredOutputObligation;
  /** Set when this turn is a tool-catalog wake continuing an earlier turn. */
  lateToolCatalogWake?: LateToolCatalogWakeTurn;
  activeFile?: AddUserMessageParams['activeFile'];
  /** Set for an automation's event: nobody typed its text into the session. */
  literalText?: true;
  /** The one session the prompt may be stored in; see SharedAgentRunParams. */
  boundSessionId?: string;
};

const NON_USER_GOAL_TURN_TRIGGERS: ReadonlySet<TurnTrigger> = new Set([
  TurnTrigger.AgentMessage,
  TurnTrigger.OrchestratorMessage,
  TurnTrigger.Automation,
  TurnTrigger.PrAutofix,
  TurnTrigger.QueuedAnswer,
  TurnTrigger.BackgroundCompletion,
  TurnTrigger.SubagentTask,
]);

function isNonUserGoalSession(
  tags: readonly SessionTag[] | undefined
): boolean {
  return (
    hasAutomationSessionTag(tags) ||
    (tags?.some(
      (tag) =>
        tag.name === SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST ||
        tag.name === SESSION_TAG_SEMANTIC_DIFF
    ) ??
      false)
  );
}

type InternalUserMessageRunParams = UserMessageRunParams & {
  continuation?: TurnContinuation;
  /**
   * The outer physical turn id that the host will emit in `agent_turn_completed`,
   * propagated across `continueTurn` recursions (coalesced queued messages,
   * stop-hook / end-of-turn continuations) so a goal set inside a coalesced
   * user message binds to the physical turn the daemon observes ending.
   */
  hostTurnId?: string;
};

type RunAgentMode = (
  | { kind: AgentTurnKind.User; userMessageRun: InternalUserMessageRunParams }
  | {
      kind: AgentTurnKind.Resume;
      pendingToolUseItems: ResumablePendingToolItem[];
      turnId?: string;
    }
) & {
  /**
   * What the readiness gate that held this turn found wrong with MCP. The
   * loop's own continuations pass none: one gate, at most one warning.
   */
  mcpStatusWarning?: McpStatusWarning;
};

/** A run's stops: the reason of the first one, once it lands. */
type StopGeneration = { reason: InterruptReason | null };

/**
 * Who a resumed turn's tool calls are attributed to, read from the history
 * the turn continues. Only a message the turn rule (`isSessionTurnUserMessage`)
 * calls a prompt can name a person, so neither a reminder nor a message the
 * model never reads does, whoever authored it. The opener is the prompt that
 * opened the turn when the history still holds it, otherwise the latest
 * prompt, so a reminder saved after a compaction cut the opener away does not
 * stand in for it; it is named only when it has an author. Its contributors
 * are the people the model heard from after the opener, in order: the authors
 * of later prompts, and whoever answered a later AskUser call. A resumed turn
 * injects none of those messages again, so nothing else would record them.
 */
function findResumedTurnPeople(
  history: readonly FactoryDroidMessage[],
  turnId: string | undefined
): {
  messageId: string | undefined;
  author: MessageAuthor | undefined;
  contributors: MessageAuthor[];
} {
  const turnOpenerIndex =
    turnId !== undefined
      ? history.findIndex(
          (message) =>
            message.id === turnId && isSessionTurnUserMessage(message)
        )
      : -1;
  const openerIndex =
    turnOpenerIndex !== -1
      ? turnOpenerIndex
      : history.findLastIndex(isSessionTurnUserMessage);
  const opener = openerIndex !== -1 ? history[openerIndex] : undefined;
  if (opener === undefined) {
    return { messageId: undefined, author: undefined, contributors: [] };
  }

  const contributors: MessageAuthor[] = [];
  const askUserCallIds = new Set<string>();
  for (const message of history.slice(openerIndex + 1)) {
    if (isSessionTurnUserMessage(message) && message.author) {
      contributors.push(message.author);
    }
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        block.name === TOOL_LLM_ID_ASK_USER
      ) {
        askUserCallIds.add(block.id);
      } else if (
        block.type === MessageContentBlockType.ToolResult &&
        block.respondedBy &&
        askUserCallIds.has(block.toolUseId)
      ) {
        contributors.push(block.respondedBy);
      }
    }
  }
  return {
    messageId: opener.author !== undefined ? opener.id : undefined,
    author: opener.author,
    contributors,
  };
}

function shouldGenerateAutomaticTitleForSubmittedMessage(params: {
  hasPriorVisibleUserMessage: boolean;
  role: string | undefined;
  visibility: string | undefined;
  literalText: true | undefined;
}): boolean {
  // Text nobody typed does not name the session; the first prompt typed
  // after it still does.
  if (params.hasPriorVisibleUserMessage || params.literalText) {
    return false;
  }

  const role = params.role ?? MessageRole.User;
  const visibility = params.visibility ?? MessageVisibility.Both;
  return isVisibleUserMessage({ role, visibility });
}

function prepareUserMessageContent({
  text,
  content,
  images,
  files,
  sessionTags,
  additionalContentBlocks,
}: {
  text: string;
  content?: UserMessageContentBlock[];
  images?: ImageAttachment[];
  files?: DocumentSource[];
  sessionTags?: SessionTag[];
  additionalContentBlocks?: TextBlock[];
}): { blocks: ContentBlock[] } {
  const blocks = buildUserMessageContentWithAttachedImageReminder({
    text,
    content,
    images,
    files,
    sessionTags,
  });
  blocks.push(...(additionalContentBlocks ?? []));
  return { blocks };
}

interface OversizedUserMessage {
  tokens: number;
  limit: number;
  modelId: string;
}

interface OutputDegenerationRetryState {
  /** A resample is outstanding: no clean send since the last degeneration. */
  attempted: boolean;
  /** Resamples spent in this agent run; never reset within the run. */
  resamples: number;
}

/**
 * The router of an Auto Model turn that has not routed yet. Until it routes,
 * `resolveActiveModel()` returns the default placeholder.
 */
function getUnprimedFactoryRouterModel(): RouterID | undefined {
  const sessionService = getSessionService();
  const displayActiveModel = sessionService.getDisplayActiveModel();
  return isRouterModel(displayActiveModel) &&
    sessionService.getEffectiveFactoryRouterModel() === undefined
    ? displayActiveModel
    : undefined;
}

function findTurnModelWindowOverflow(
  tokens: number
): OversizedUserMessage | undefined {
  const { modelSetting, reasoningEffort } =
    resolveTurnModelContext(getSessionService());
  const limit = getSettingsService().getModelInputWindow({
    modelId: modelSetting,
    reasoningEffort,
  }).maxInputTokens;
  return tokens > limit ? { tokens, limit, modelId: modelSetting } : undefined;
}

/**
 * The window overflow a turn may refuse this visible user message for (see
 * `refuseOversizedUserMessage`), judged without routing: an Auto Model turn
 * that has not routed yet may route to its smallest candidate.
 */
export function findPossibleTurnModelWindowOverflow(
  message: FactoryDroidMessage
): OversizedUserMessage | undefined {
  const tokens = estimateMessageInputTokens(message);
  const routerModelId = getUnprimedFactoryRouterModel();
  if (!routerModelId) return findTurnModelWindowOverflow(tokens);
  const windows = getFactoryRouterCandidateInputWindows(routerModelId);
  if (windows.length === 0) return undefined;
  const smallestWindow = Math.min(...windows);
  return tokens > smallestWindow
    ? { tokens, limit: smallestWindow, modelId: routerModelId }
    : undefined;
}

/** The user-only notice for a user message refused as too large. */
export function formatUserMessageTooLargeNotice({
  tokens,
  limit,
  modelId,
}: OversizedUserMessage): string {
  return getI18n().t('errors:agent.userMessageTooLarge', {
    tokens: tokens.toLocaleString(),
    model: getTuiModelDisplayInfo(modelId).displayName,
    limit: limit.toLocaleString(),
  });
}

/**
 * Stable id for the active-subagents roster of one compaction, so the
 * persisted row identifies the compaction it belongs to.
 */
function activeSubagentsReminderMessageId(compactionSummaryId: string): string {
  return `${ACTIVE_SUBAGENTS_REMINDER_MESSAGE_ID_PREFIX}${compactionSummaryId}`;
}

/** Stable id for the running-Scripts roster of one compaction. */
function runningScriptsReminderMessageId(compactionSummaryId: string): string {
  return `${RUNNING_SCRIPTS_REMINDER_MESSAGE_ID_PREFIX}${compactionSummaryId}`;
}

/** Stable id for the pending queued AskUser roster of one compaction. */
function queuedAskUserReminderMessageId(compactionSummaryId: string): string {
  return `${QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX}${compactionSummaryId}`;
}

/** Stable id for the running background Executes roster of one compaction. */
function backgroundExecutesReminderMessageId(
  compactionSummaryId: string
): string {
  return `${BACKGROUND_EXECUTES_REMINDER_MESSAGE_ID_PREFIX}${compactionSummaryId}`;
}

/** The receipt the model reads for a request a stop for `reason` cut off. */
function requestInterruptedText(reason: InterruptReason): string {
  switch (reason) {
    case InterruptReason.User:
      return REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT;
    case InterruptReason.Shutdown:
      return REQUEST_INTERRUPTED_BY_SHUTDOWN_RESULT_TEXT;
    default:
      return assertNever(reason);
  }
}

/** The idle_prompt Notification of a turn a stop for `reason` ended. */
function stoppedIdlePromptText(reason: InterruptReason): string {
  switch (reason) {
    case InterruptReason.User:
      return 'Agent stopped by user and is waiting for input';
    case InterruptReason.Shutdown:
      return 'Agent stopped because the process hosting this session shut down';
    default:
      return assertNever(reason);
  }
}

export class AgentLoop {
  // ── Dependencies (from params) ──
  private params: AgentLoopParams;

  // ── State (replaces useState) ──
  private _state: AgentState = {
    status: {
      state: AgentStatusState.Idle,
    },
    error: null,
  };

  private _tokenLimitChoice: TokenLimitChoice | null = null;

  private _isCancelling = false;

  // True when the most recent turn ended because an approver-backed subagent's
  // forwarded permission was rejected. Read by the runner to
  // emit AgentTurnCompletionReason.PermissionRejected.
  private _endedDueToPermissionRejection = false;

  // True when the most recent turn ended early in non-interactive mode
  // because a tool needed a permission it was denied.
  private _endedEarlyForInsufficientPermission = false;

  // The hook stop that ended the most recent turn, when one did. Read by
  // the runner, whose terminal error is then the stop reason, and which
  // learns from it whether the hook owner's notice already presented it.
  private _hookStop: HookStopError | undefined;

  // True when the most recent turn ended cancelled. Besides a user stop, this
  // covers a tool whose own user cancellation (e.g. a dismissed question)
  // aborted its batch, which no host stop latch observes.
  private _endedCancelled = false;

  // How the latest run ended, for the turn's record (see consumeTurnExit).
  private turnExit: AgentTurnExit = {};

  // ── Refs (replaces useRef) ──
  private cancellationPromiseRef: Promise<void> | null = null;

  // The sessions stopAgent interrupted since a turn last published their
  // interrupt notice, each with that stop's cancellation. The turn awaits it
  // before publishing so a detached run cancelled late still lands in the
  // same notice. Keyed by the session a stop interrupted, which a load can
  // have replaced as the current one by the time the turn wraps up.
  private readonly scriptInterruptions = new Map<string, Promise<void>>();

  private compactionAbortRef: AbortController | null = null;

  // Ends the wait in flight that the turn's stop cuts short: a request's wait
  // to plan its machines notice, or a queued prompt's hooks.
  private turnStopWaitRef: AbortController | null = null;

  private wrapUpAbortRef: AbortController | null = null;

  private summaryRefs: {
    latest?: LastSummaryMeta;
    latestLlm?: LastSummaryMeta;
  } = {};

  // Re-anchoring projects the whole transcript, and boundary reads run many
  // times per request, so a result is kept until the tool mode, the stored
  // anchor's position, or the row count changes. Rows after the anchor count:
  // a Script call projects through the nested rows stored after it.
  private readonly requestAnchoredSummaries = new WeakMap<
    LastSummaryMeta,
    {
      mode: ToolExecutionMode;
      position: number;
      rows: number;
      summary: LastSummaryMeta;
    }
  >();

  private runningRef = false;

  private _pendingSpecHandoff: ApprovedSpecNewSessionPayload | null = null;

  // ── MCP auth push reminders ──
  private mcpAuthWatcherCleanup: (() => void) | null = null;

  // Set synchronously by MCP service events, consumed at the next mid-turn
  // safe boundary. The following user turn's turn-start plan heals the
  // transcript from scratch otherwise.
  private mcpAuthStateDirty = false;

  // Session this loop's auth-reminder writes belong to, captured when a turn
  // resolves its session id. The mid-turn consume point resolves
  // process-global state that a session switch re-points, so
  // appendMcpAuthReminderIfChanged must abort once the current session no
  // longer matches this one.
  private mcpAuthReminderSessionId: string | null = null;

  // The stop generation a call entering now joins, and the one the current
  // run joined when its call entered. A stop names the open generation and
  // opens the next, so a run reads the first stop since its call entered:
  // one that lands before the run first reads it still ends the turn, and
  // one from an earlier turn does not. Unlike _isCancelling the record stays
  // after stopAgent() settles, so a wrap-up step that resumes later still
  // sees the stop, and what the run writes after it names that first stop.
  private openStopGeneration: StopGeneration = { reason: null };

  private runStopGeneration = this.openStopGeneration;

  private get turnStopRequested(): boolean {
    return this.runStopGeneration.reason !== null;
  }

  // A turn that ended cancelled with no stop recorded (an abort no stop of
  // this run caused) reads as the user's.
  private get turnStopCause(): InterruptReason {
    return this.runStopGeneration.reason ?? InterruptReason.User;
  }

  // Id of the assistant message whose append the run loop is awaiting. The
  // id is committed before that append resolves, so a stop sweep in between
  // would see a durable owner; the loop records this response's calls itself.
  private appendingResponseId: string | null = null;

  // Fingerprint of the MCP state behind the last completed mid-turn auth
  // plan. Consuming the dirty bit rebuilds the full MCP status snapshot
  // (settings reads, keychain calls) on the critical path, so an event burst
  // that nets out to the same state is skipped by comparing this first.
  private lastMcpAuthPlanFingerprint: string | null = null;

  // The workstream lead this machine was found to have saved. A saved
  // session stays saved, so admission reads each lead once; a lead not found
  // is read again, since its agent's turns are refused before any model work.
  private leadSavedHere: string | undefined;

  // ── LLM streaming core ──
  private llmClientsRef: { current: LlmClients } = {
    current: createLlmClients(),
  };

  private abortControllerRef: { current: AbortController | null } = {
    current: null,
  };

  private systemPromptOverrideRef: { current: string | undefined };

  private llmCore: ReturnType<typeof createLLMStreamingCore>;

  // ── Tool executor (replaces useToolExecution) ──
  private toolExecutor: ToolExecutor;

  private structuredOutputObligation: StructuredOutputObligation | undefined;

  constructor(params: AgentLoopParams) {
    this.params = params;
    this.structuredOutputObligation =
      params.toolExecutionContext?.structuredOutputObligation;

    // Set up ref-like objects for LLM streaming core
    const self = this;
    this.systemPromptOverrideRef = { current: params.systemPromptOverride };
    const getRetryStrategy = () =>
      getDroidRuntimeService().isNonInteractiveCLIMode() ||
      isMissionWorkerSession(getSessionService().getCurrentSessionTags?.())
        ? RetryStrategy.NonInteractive
        : RetryStrategy.Interactive;

    this.llmCore = createLLMStreamingCore({
      llmClientsRef: this.llmClientsRef,
      abortControllerRef: this.abortControllerRef,
      getSystemPromptOverride: () => this.systemPromptOverrideRef.current,
      getOutputStylePrompt: () => resolveSessionOutputStylePrompt(),
      getPersonalInstructions: resolveSessionPersonalInstructions,
      session: getSessionService(),
      settings: getSettingsService(),
      getRetryStrategy,
    });

    // Initialize tool executor
    this.toolExecutor = new ToolExecutor({
      updateToolResult: this.wrappedUpdateToolResult.bind(this),
      setToolError: this.wrappedSetToolError.bind(this),
      updateToolStatus: params.updateToolStatus,
      updateToolExecutionPhase: params.updateToolExecutionPhase,
      updateToolCallInput: params.updateToolCallInput,
      context: {
        ...params.toolExecutionContext,
        get ideClient() {
          return params.getIdeClient?.();
        },
        get structuredOutputObligation() {
          return self.structuredOutputObligation;
        },
        interruptReason: () => self.runStopGeneration.reason ?? undefined,
      },
      updateAction: params.updateAction,
      getToolExecutions: params.getToolExecutions,
      onToolStreamingUpdate: emitToolStreamingUpdate,
      keypressCallbacks: params.keypressCallbacks,
      onPendingConfirmationChange: (confirmation) => {
        params.onPendingConfirmationChange?.(confirmation);
        // Update agent status based on confirmation state
        this.updateAgentStatusForConfirmation(
          !!confirmation,
          this._state.status.state
        );
      },
    });
  }

  private initModel(modelId: string): void {
    const initialization = this.llmCore.initModel({ modelId });
    // The core joins process-local initialization synchronously before its first
    // await, so the lifecycle waiter can now release ownership safely.
    abortActiveModelInit();
    void initialization.catch((error: unknown) => {
      if (isAbortError(error)) return;
      logWarn('[Agent] Proactive model initialization did not complete', {
        modelId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    });
  }

  // ── Public getters ──

  get state(): AgentState {
    return this._state;
  }

  get tokenLimitChoice() {
    return this._tokenLimitChoice;
  }

  get isCancelling(): boolean {
    return this._isCancelling;
  }

  didEndDueToPermissionRejection(): boolean {
    return this._endedDueToPermissionRejection;
  }

  didEndEarlyForInsufficientPermission(): boolean {
    return this._endedEarlyForInsufficientPermission;
  }

  get hookStop(): HookStopError | undefined {
    return this._hookStop;
  }

  didEndCancelled(): boolean {
    return this._endedCancelled;
  }

  /**
   * How the latest run ended. Clears it, so a turn that ends before its run
   * records anything reads as unknown rather than as the previous turn.
   */
  consumeTurnExit(): AgentTurnExit {
    const exit = this.turnExit;
    this.turnExit = {};
    return exit;
  }

  get pendingConfirmation(): BatchToolConfirmationDetails | null {
    return this.toolExecutor.getPendingConfirmation();
  }

  /**
   * Consume the pending spec handoff payload (if any).
   * Returns the payload and clears it, so callers get it exactly once.
   * Used by non-TUI modes (exec, JSON-RPC) via sharedAgentRunner.
   */
  consumePendingSpecHandoff(): ApprovedSpecNewSessionPayload | null {
    const payload = this._pendingSpecHandoff;
    this._pendingSpecHandoff = null;
    return payload;
  }

  // ── State management (replaces setState) ──

  private setState(
    updater: AgentState | ((prev: AgentState) => AgentState)
  ): void {
    const newState =
      typeof updater === 'function' ? updater(this._state) : updater;
    this._state = newState;
    this.params.onStateChange?.(newState);
  }

  private setTokenLimitChoice(choice: typeof this._tokenLimitChoice): void {
    this._tokenLimitChoice = choice;
    this.params.onTokenLimitChoiceChange?.(choice);
  }

  private setIsCancelling(value: boolean): void {
    this._isCancelling = value;
    this.params.onCancellingChange?.(value);
  }

  // ── Initialize LLM clients ──

  initializeLLMClients(): boolean {
    try {
      const sessionService = getSessionService();
      const selectedModel = resolveActiveModel(sessionService);
      const customModels = getSettingsService().getCustomModels();
      const customModel = findCustomModel(selectedModel, customModels);
      const modelProvider = getTuiModelConfig(selectedModel).modelProvider;
      const completeModelInitialization = (): true => {
        this.initModel(selectedModel);
        return true;
      };

      let isFireworksAnthropicCompat = false;
      try {
        const registryConfig = getLLMConfig({
          modelId: selectedModel as ModelID,
        });
        isFireworksAnthropicCompat =
          modelProvider === ModelProvider.FACTORY &&
          (registryConfig.apiProviders?.includes(ApiProvider.FIREWORKS) ??
            false) &&
          registryConfig.apiModelProvider === ModelProvider.ANTHROPIC;
      } catch {
        // custom/unknown model
      }

      // Bedrock custom models have no HTTP baseUrl to validate. The common
      // completion path below starts async credential/client initialization.
      if (isBedrockCustomModel(customModel)) {
        return completeModelInitialization();
      }

      // HTTP custom clients are constructed by droid-core initialization so static,
      // keyless, and apiKeyHelper-backed models share one auth path.
      if (customModel) {
        if (!customModel.baseUrl) {
          throw new MetaError('Invalid base URL for custom model', {
            value: {
              modelId: customModel.model,
              configPath: `${getFactoryDirName()}/config.json`,
              hint: 'Please provide a valid base URL',
            },
          });
        }
        return completeModelInitialization();
      }

      // getProxyBaseURL applies the same provider-to-path mapping this block
      // used to inline, including the Fireworks Anthropic-compat case, and
      // takes resolved managed endpoints so on-prem deployments are honoured.
      const baseConfig = {
        apiKey: PROXY_API_KEY_PLACEHOLDER,
        defaultHeaders: PROXY_UNREAD_SDK_HEADERS,
        baseURL: getProxyBaseURL(
          selectedModel,
          modelProvider,
          getManagedLlmProxyUrls()
        ),
        fetch: getManagedLlmTransport(),
      };

      const apiTimeout = getSettingsService().getLlmRequestTimeout();

      const clients = this.llmClientsRef.current;
      // maxRetries: 0 keeps withSendMessageRetry (droid-core) as the single
      // retry authority; the SDK default (2) would stack multiplicatively on
      // the app-level retry loop and fan one logical send into many backend
      // requests when connections drop before response headers arrive.
      if (isFireworksAnthropicCompat) {
        clients.anthropic = new ExplicitHeadersAnthropic({
          ...baseConfig,
          timeout: apiTimeout,
          maxRetries: 0,
        });
        clients.openai = null;
      } else if (
        modelProvider === ModelProvider.OPENAI ||
        modelProvider === ModelProvider.GENERIC_CHAT_COMPLETION_API ||
        modelProvider === ModelProvider.FACTORY ||
        modelProvider === ModelProvider.GOOGLE ||
        modelProvider === ModelProvider.XAI
      ) {
        clients.openai = new ExplicitHeadersOpenAI({
          ...baseConfig,
          timeout: apiTimeout,
          maxRetries: 0,
        });
        clients.anthropic = null;
      } else {
        clients.anthropic = new ExplicitHeadersAnthropic({
          ...baseConfig,
          timeout: apiTimeout,
          maxRetries: 0,
        });
        clients.openai = null;
      }

      return true;
    } catch (error) {
      logException(
        error,
        '[LLM] Failed to initialize LLM clients in AgentLoop'
      );
      const clients = this.llmClientsRef.current;
      clients.anthropic = null;
      clients.openai = null;
      clients.bedrock = null;
      return false;
    }
  }

  // ── Wrapped tool result callbacks (forward to exec event callbacks) ──

  private wrappedUpdateToolResult(
    toolId: string,
    content: ToolResultContent,
    modelContent: string | undefined,
    respondedBy?: MessageAuthor
  ): void {
    const sessionId = getSessionService().getCurrentSessionId();
    const contentStr = toolResultDisplayText(content);

    const messageId = this.params.updateToolResult(
      toolId,
      content,
      modelContent,
      respondedBy
    );

    if (sessionId) {
      this.emitToolCompletion({
        toolId,
        result: contentStr,
        content,
        isError: contentStr.startsWith(ERROR_PREFIX),
        sessionId,
        messageId,
        respondedBy,
      });
    }
  }

  /**
   * Settles pending calls the loop will never run: in memory and for live
   * clients at once; in the transcript only when the owning assistant message
   * is already there and the loop is not about to record them itself, as a
   * record without a durable owner answers no tool_use on reload. Returns
   * the persisted ids.
   */
  private settlePendingToolCalls(
    toolIds: readonly string[],
    error: string,
    messageId: string
  ): string[] {
    const sessionService = getSessionService();
    const executions = this.params.getToolExecutions();
    const persistedToolIds = toolIds.filter((toolId) => {
      const settled = this.wrappedSetToolError(
        toolId,
        error,
        toolResultErrorMessage(error),
        undefined,
        messageId
      );
      const ownerId = executions.get(toolId)?.batchId;
      return (
        settled !== undefined &&
        ownerId !== undefined &&
        ownerId !== this.appendingResponseId &&
        sessionService.hasPersistedMessage(ownerId)
      );
    });
    persistUnrunToolSettlementsInBackground({
      toolIds: persistedToolIds,
      error,
      messageId,
    });
    return persistedToolIds;
  }

  /**
   * A settled call's live result is keyed on the message holding its block;
   * a settlement persisted outside the batch passes the `messageId` it was
   * appended under instead.
   */
  private wrappedSetToolError(
    toolId: string,
    error: string,
    modelContent: ToolResultContent,
    options?: ToolErrorOptions,
    messageId?: string
  ): SettledToolCall | undefined {
    const sessionId = getSessionService().getCurrentSessionId();

    const settled = this.params.setToolError(
      toolId,
      error,
      modelContent,
      options
    );

    if (sessionId) {
      // A failed call that produced blocks shows them to the user, as a reload
      // does. A failure that is only a message shows the user's `error` under
      // the same envelope a reload will read, because `modelContent` may carry
      // guidance worded for the model alone.
      const displayed: ToolResultContent = Array.isArray(modelContent)
        ? modelContent
        : toolResultErrorMessage(error);
      this.emitToolCompletion({
        toolId,
        result: toolResultDisplayText(displayed),
        content: displayed,
        isError: true,
        sessionId,
        messageId: settled && (messageId ?? settled.carrierId),
        ...options,
      });
    }
    return settled;
  }

  /**
   * Emit one tool's completion so the SessionStore (and therefore the UI)
   * updates as each tool completes instead of when the whole batch is
   * persisted via appendMessage. `result` is the text ToolCallComplete shows;
   * `content` is what ToolResult carries so non-text blocks reach clients
   * live, byte for byte what persistence keeps (model-only guidance travels
   * beside it as `modelContent`). The ToolResult is keyed on the message
   * holding the result, whatever that message's role, so a client places it
   * where a reload would; a result no message holds sends only
   * ToolCallComplete.
   */
  private emitToolCompletion({
    toolId,
    result,
    content,
    isError,
    sessionId,
    messageId,
    respondedBy,
    modelOnly,
  }: {
    toolId: string;
    result: string;
    content: ToolResultContent;
    isError: boolean;
    sessionId: string;
    messageId: string | undefined;
  } & ToolErrorOptions): void {
    agentEventBus.emit(AgentEvent.ToolCallComplete, {
      id: toolId,
      result,
      isError,
      sessionId,
    });
    if (!messageId) return;

    agentEventBus.emit(AgentEvent.ToolResult, {
      toolUseId: toolId,
      messageId,
      content,
      isError,
      sessionId,
      ...(respondedBy && { respondedBy }),
      ...(modelOnly && { modelOnly }),
    });
  }

  // ── Helper: persist a system message ──

  private persistSystem(
    text: string,
    visibility: SystemNoticeVisibility = MessageVisibility.Both
  ): HistoryMessage {
    return persistSystemHelper(this.params.updateAction, text, visibility);
  }

  /**
   * Tells the user that the organization disabled the reasoning level a
   * request asks its model for and which level runs instead, once per
   * step-down. `sessionId` is the session the request is sent in, whatever is
   * current by the time the notice is written. That session's transcript
   * decides "already told": its latest notice for the model and asked level
   * names the same running level, and the model has not answered at the
   * asked level since (the rule was lifted in between). The notice is for
   * display: a failure to read or write it is logged, never thrown.
   */
  private async postReasoningEffortPolicyNotice(
    sessionId: string,
    stepDown: ResolvedReasoningEffort
  ): Promise<void> {
    if (stepDown.requested === stepDown.used) return;
    const sessionService = getSessionService();
    try {
      if (
        sessionService.getNotifiedReasoningEffortStepDown(
          sessionId,
          stepDown.modelId,
          stepDown.requested
        ) === stepDown.used
      ) {
        return;
      }
      await sessionService.appendUserOnlySystemMessage(
        buildReasoningEffortDisabledNotice(stepDown).message,
        {
          sessionId,
          noticeKind: SystemNoticeKind.ReasoningEffortDisabled,
          reasoningEffortStepDown: stepDown,
        }
      );
    } catch (error) {
      logWarn('[Agent] Could not save the reasoning level notice', {
        cause: error,
      });
    }
  }

  /**
   * The one way a submitted or queued message is refused, reported where the
   * refusal happens (a failed save, or a size check) so the user hears of
   * every refused message even though the turn only carries the first failed
   * save out, and the turn owner learns of each one it must hand back. The
   * notice names no request: clients read a request-correlated message as
   * that request's prompt confirmed and would drop the prompt being handed
   * back. A transcript that just refused the message cannot hold its notice
   * either. A refused prompt's notice is already shown.
   */
  private refuseSubmittedMessage(refusal: SubmittedMessageRefusedError): void {
    if (refusal instanceof SubmittedMessageNotSavedError) {
      showUnstoredSystemNotice(this.params.updateAction, refusal.message);
    } else if (!(refusal instanceof SubmittedPromptRefusedError)) {
      this.persistSystem(refusal.message, MessageVisibility.UserOnly);
    }
    this.params.onSubmittedMessageRefused?.(refusal);
  }

  /**
   * Ends the turn on the one failure it carries out of a save. The user
   * already saw the notice at the failed append, and the transcript that
   * refused the message cannot hold a generic error notice either. Every
   * path that raises the error ends here, the turn body and the wrap-up
   * drains alike, so no host hears of it twice.
   */
  private endTurnOnUnsavedSubmission(
    error: SubmittedMessageNotSavedError,
    turnSessionId: string | undefined
  ): void {
    logWarn('[Agent] Ended a turn whose message could not be saved', {
      cause: error.refusal,
    });
    this.recordRefusedSave(AgentTurnEnding.MessageNotSaved, error);
    this.endTurnOnReportedError(
      error,
      classifyAgentTurnCompletionReason(error),
      turnSessionId
    );
  }

  /**
   * Ends the turn on a record the transcript refused, as a failed save
   * whatever the refusal reads like. The transcript that refused the record
   * cannot hold a notice about it either, and clients learn of a stored
   * notice only once its append succeeds.
   */
  private endTurnOnUnsavedRecord(
    error: TurnRecordNotSavedError,
    turnSessionId: string | undefined
  ): void {
    logWarn('[Agent] Turn ended: a record it needs was not saved', {
      cause: error.refusal,
    });
    this.recordRefusedSave(AgentTurnEnding.RecordNotSaved, error);
    this.endTurnOnReportedError(
      error,
      AgentTurnCompletionReason.Error,
      turnSessionId,
      error.shownMessage
    );
    showUnstoredSystemNotice(
      this.params.updateAction,
      getI18n().t('errors:agent.errorPrefix', { message: error.shownMessage })
    );
  }

  /**
   * Records a refused save on the turn's exit, named as the progress counter
   * names it. A run that reached another exit before a wrap-up save was
   * refused keeps that exit, and the first refusal of the run is the one
   * named.
   */
  private recordRefusedSave(
    ending: AgentTurnEnding,
    error: SubmittedMessageNotSavedError | TurnRecordNotSavedError
  ): void {
    this.turnExit.ending ??= ending;
    this.turnExit.errorType ??= extractAgentErrorType(error);
  }

  /**
   * Ends the turn on a failure whose notice its caller shows: the turn's
   * record of it, and the error clients learn the turn ended with, both
   * under `shown`. Nothing else is said.
   */
  private endTurnOnReportedError(
    error: Error,
    reason: AgentTurnCompletionReason,
    turnSessionId: string | undefined,
    shown = error.message
  ): void {
    this.setState((prev) => ({
      ...prev,
      error: shown,
      errorCompletionReason: reason,
    }));
    ghosttyProgressMarkError();
    this.emitTurnError({ error, turnSessionId, userMessage: shown });
  }

  /**
   * Publishes the error a turn ended with under the session the turn started
   * in: a session loaded while the turn ran is the current one by now, and
   * the error is not that session's. A turn refused before it takes its
   * session (both structured-output deliveries requested) fails in the
   * session it would have run in.
   */
  private emitTurnError({
    error,
    turnSessionId,
    userMessage,
  }: {
    error: unknown;
    turnSessionId: string | undefined;
    userMessage?: string;
  }): void {
    const sessionId =
      turnSessionId ?? getSessionService().getCurrentSessionId();
    if (sessionId) {
      agentEventBus.emit(AgentEvent.AgentError, {
        error,
        sessionId,
        userMessage,
      });
    }
  }

  /** The names of the deferred tools the session has loaded, as its catalog snapshot names them now. */
  private namesOfLoadedDeferredTools(sessionId: string): Set<string> {
    const loaded = getDeferredToolsService().getLoaded(sessionId);
    return new Set(
      getDeferredToolsForSearch(sessionId)
        .filter(({ deferred, selector }) => deferred && loaded.has(selector))
        .map(({ spec }) => spec.name)
    );
  }

  private async persistDeferredScriptToolReminder(
    sessionId: string
  ): Promise<void> {
    if (getEffectiveToolExecutionMode() !== ToolExecutionMode.ScriptOnly) {
      return;
    }
    // Dedupe against the raw transcript: only the LLM-only rows the CLI
    // persisted count as announcements, so a pasted copy of a reminder
    // cannot suppress the genuine declaration.
    const history = this.params.getRawConversationHistory();
    const reminder = buildDeferredScriptToolReminder(
      getDeferredToolsForSearch(sessionId),
      getDeferredToolsService().getLoaded(sessionId),
      announcedScriptToolDeclarations(
        history.slice(resolveSummarySuffixStart(history, this.lastSummaryRef))
      )
    );
    if (reminder) {
      await persistLlmOnlyReminder(this.params.updateAction, reminder, {
        compactionSummaryId: this.lastSummaryRef?.id,
      });
    }
  }

  // ── Public methods ──

  isAgentRunning(): boolean {
    return this.runningRef;
  }

  /**
   * Keep the mission state machine consistent with the agent loop whenever a
   * non-delegated session's turn is stopped, regardless of which exec mode
   * (stream-jsonrpc, ACP, renderless exec, TUI) initiated the interrupt.
   * Between workers the mission sits in OrchestratorTurn/Running while the
   * orchestrator LLM streams with no start_mission_run tool active, so
   * aborting the agent turn alone would strand the mission in an active
   * state. pauseMissionRunner is idempotent: it dedupes in-flight pauses and
   * only transitions active mission states (a mission still in Planning is
   * moved to AwaitingInput instead of Paused).
   */
  /**
   * Tell the model which Script runs the stop terminated, and why. Runs the
   * model had released as running have no outer tool result left, so this
   * LLM-only notice is their terminal publication. A stop during tool
   * execution ends the turn without wasCancelled, so this runs on every turn
   * end, and again when wrap-up finishes after a stop that landed during it;
   * it is a no-op when no run was interrupted.
   *
   * It publishes for each session a stop interrupted, and for the turn's own
   * so a run whose stamp failed there is stamped again. It never reads the
   * current session to choose: a load can have replaced the stopped session
   * by now, and the notice's writer then refuses it, which leaves its runs
   * held for that session's next notice.
   */
  private async publishScriptInterruptNotice(
    turnSessionId: string | undefined
  ): Promise<void> {
    const interruptions = new Map(this.scriptInterruptions);
    this.scriptInterruptions.clear();
    const scriptRuns = getScriptRunsIfStarted();
    // A stop that found no ScriptRuns held no run.
    if (!scriptRuns) return;
    const sessionIds = new Set(interruptions.keys());
    if (turnSessionId) sessionIds.add(turnSessionId);
    await Promise.all(
      [...sessionIds].map(async (sessionId) => {
        try {
          await withTurnWrapUpStep({
            sessionId: turnSessionId,
            step: AgentWrapUpStep.InterruptNotice,
            run: async () => {
              await interruptions.get(sessionId);
              await scriptRuns.publishInterruptNotice(
                sessionId,
                this.params.updateAction
              );
            },
          });
        } catch (error) {
          logWarn('[Agent] Failed to publish Script interrupt notice', {
            cause: error,
          });
        }
      })
    );
  }

  /**
   * Stop Script runs still going when the session switches to direct tools.
   * Direct-only history replays each run's nested calls in place, so a run
   * that kept adding calls would rewrite history the model already saw, and
   * WaitForScript can no longer collect it. The notice is the runs' terminal
   * publication, which keeps recovery from announcing them again later.
   */
  private async stopScriptRunsForDirectTools(sessionId: string): Promise<void> {
    const scriptRuns = getScriptRunsIfStarted();
    if (!scriptRuns) return;
    try {
      // An automatic cleanup, not a stop of the agent: its runs take the
      // ordinary cancellation receipt on purpose, and its notice is its own.
      await scriptRuns.interruptSession(sessionId, InterruptReason.User, {
        // The session flag, not the effective one: the mode is already
        // direct, yet Tasks the stopped runs launched under the flag keep
        // running.
        formatNotice: (states, _reason, carried) =>
          getScriptStoppedForDirectToolsNoticeText(
            states,
            getSessionService().getAllowSubagentsInScripts(),
            carried
          ),
      });
      await scriptRuns.publishInterruptNotice(
        sessionId,
        this.params.updateAction
      );
    } catch (error) {
      logWarn('[Agent] Failed to stop Script runs for direct tools', {
        cause: error,
      });
    }
  }

  private async pauseMissionOnInterrupt(): Promise<void> {
    const sessionService = getSessionService();
    const tags = sessionService.getCurrentSessionTags?.() ?? [];
    if (isDelegatedTurnExitSession(tags) || isSideChatSession()) {
      return;
    }
    const sessionId = sessionService.getCurrentSessionId();
    if (!sessionId) {
      return;
    }
    const missionSessionId = sessionService.getDecompMissionId() ?? sessionId;
    try {
      await pauseMissionRunner(missionSessionId);
    } catch (error) {
      logWarn('[Agent] Failed to pause mission on interrupt', {
        sessionId,
        missionSessionId,
        cause: error,
      });
    }
  }

  /**
   * @param reason why the turn stops; the run names the reason of the first
   *   stop counted against it, so a later stop of the same run changes nothing
   */
  async stopAgent(reason: InterruptReason): Promise<void> {
    // Every stop aborts the wrap-up, request, compaction and transcript disk
    // waits in flight (or arms the client to abort the next request) and
    // counts against the current run. That includes a stop the dedup below
    // folds into a cancellation that is still running: that cancellation can
    // be an earlier run's, whose aborts came before this run's request
    // existed.
    this.wrapUpAbortRef?.abort();
    this.openStopGeneration.reason = reason;
    this.openStopGeneration = { reason: null };
    this.llmCore.abortStreaming();
    getSessionService().abortMessageWrites();
    try {
      this.compactionAbortRef?.abort();
    } catch {
      logWarn('[Compaction] Failed to abort compaction summarization');
    }
    this.turnStopWaitRef?.abort();
    // Prevent duplicate cancellations
    if (this.cancellationPromiseRef) {
      logInfo(
        '[Agent] stopAgent already in progress, returning existing promise'
      );
      return this.cancellationPromiseRef;
    }

    const cancellationPromise = (async () => {
      // Published with the stop request so a wrap-up that reads
      // turnStopRequested waits for the Script interruption below, including
      // while cancelAllTools is still running. A stop the dedup above folds
      // in shares this cancellation's interruption instead of starting one.
      const scriptsInterrupted = Promise.withResolvers<void>();
      try {
        this.setIsCancelling(true);
        logInfo('[Agent] stopAgent called');
        const stoppedSessionId = getSessionService().getCurrentSessionId();
        if (stoppedSessionId) {
          this.scriptInterruptions.set(
            stoppedSessionId,
            scriptsInterrupted.promise
          );
          takeLateToolCatalogWake(stoppedSessionId);
        }

        // cancelAllTools aborts the batch before it first awaits, so a
        // foreground Script or WaitForScript claims its run's cancellation
        // result before the session interruption below joins it.
        const toolsCancelled = this.toolExecutor.cancelAllTools();
        // Script is a meta tool call, so a stop also interrupts runs the
        // model already released as running; cancelAllTools only reaches the
        // one still observed by a foreground Script or WaitForScript call.
        // Started before anything here awaits: it holds the runs' output out
        // of new turns, and hosts drain their queued turns as soon as the
        // stop starts.
        const scriptRuns = getScriptRunsIfStarted();
        const scriptInterruption =
          stoppedSessionId && scriptRuns
            ? scriptRuns
                .interruptSession(stoppedSessionId, reason)
                .catch((error) => {
                  logWarn('[Agent] Error interrupting session Scripts', {
                    cause: error,
                  });
                })
            : undefined;

        let batchToolIds: ReadonlySet<string> = new Set();
        try {
          batchToolIds = await toolsCancelled;
        } catch (error) {
          logWarn('[Agent] Error cancelling tools', { cause: error });
        }
        await scriptInterruption;

        ghosttyProgressMarkError();

        // Read after cancelAllTools on purpose: every tool the batch owns
        // settles through the batch (which persists their cancelled results,
        // a tool still waiting for approval included), so this covers only
        // pending tools the batch never owned.
        const pendingToolIds = this.params
          .getPendingToolIds()
          .filter((toolId) => !batchToolIds.has(toolId));

        if (pendingToolIds.length > 0) {
          const persistedToolIds = this.settlePendingToolCalls(
            pendingToolIds,
            stoppedToolResultText(reason),
            // Never the last tool message id: a batch persists its own
            // results under it, possibly while this append is in flight.
            generateUUID()
          );

          // The note goes with the results it explains. A stream still open
          // has no tool message yet, and the last one holds an earlier
          // batch's results.
          if (persistedToolIds.length > 0) {
            this.params.updateAction({
              type: 'APPEND_TO_TOOL_RESULTS',
              content: requestInterruptedText(reason),
            });
          }
        }
      } finally {
        scriptsInterrupted.resolve();
        // Pause in a finally so a failing cancellation step cannot leave the
        // mission stranded in an active state (pause button + disabled
        // composer) until a second interrupt.
        await this.pauseMissionOnInterrupt();
        // Don't clear isCancelling here - it will be cleared when ref is cleared
      }
    })();

    this.cancellationPromiseRef = cancellationPromise;

    void cancellationPromise.finally(() => {
      if (this.cancellationPromiseRef === cancellationPromise) {
        this.cancellationPromiseRef = null;
        this.setIsCancelling(false);
      }
    });

    return cancellationPromise;
  }

  async stopAgentWithTimeout(timeoutMs = 5000): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    await Promise.race([
      this.stopAgent(InterruptReason.User).finally(() => {
        // Cancel the timeout if stopAgent resolves before it fires
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
        }
      }),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(() => {
          logWarn('[Agent] Cancellation timeout exceeded', {
            timeout: timeoutMs,
          });
          // Clear the stale cancellation promise so future cancel attempts
          // don't return a stuck/unresolved promise
          this.cancellationPromiseRef = null;
          this.setIsCancelling(false);
          resolve();
        }, timeoutMs);
      }),
    ]);
  }

  clearConversation(): void {
    this.params.updateAction({ type: 'CLEAR_HISTORY' });
    this.setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        lastTokenUsage: undefined,
      },
    }));
  }

  clearSummary(): void {
    this.setSummaryRefs(undefined);
  }

  // Every summary boundary read goes through these two, so request assembly,
  // the reminder planners, and compaction resolve the same suffix even for a
  // stored anchor that request history drops.
  private get lastSummaryRef(): LastSummaryMeta | undefined {
    return this.anchoredInRequestHistory(this.summaryRefs.latest);
  }

  private get lastLlmSummaryRef(): LastSummaryMeta | undefined {
    return this.anchoredInRequestHistory(this.summaryRefs.latestLlm);
  }

  private anchoredInRequestHistory(
    summary: LastSummaryMeta | undefined
  ): LastSummaryMeta | undefined {
    if (!summary) return undefined;
    const messages = this.params.getRawConversationHistory();
    const position = messages.findIndex(
      (message) => message.id === summary.anchorId
    );
    const mode = getEffectiveToolExecutionMode();
    const cached = this.requestAnchoredSummaries.get(summary);
    if (
      cached?.mode === mode &&
      cached.position === position &&
      cached.rows === messages.length
    ) {
      return cached.summary;
    }
    const anchored = anchorSummaryInRequestHistory(summary, messages, mode);
    this.requestAnchoredSummaries.set(summary, {
      mode,
      position,
      rows: messages.length,
      summary: anchored,
    });
    return anchored;
  }

  /** Tell the user, once per session, about folders a persisted reminder skipped. */
  private noticeSkippedFolders(folders: readonly string[]): void {
    if (folders.length === 0) return;
    const notice = formatUntrustedFolderNotice(
      getSessionService().takeUnnotifiedUntrustedFolders(folders)
    );
    if (notice) this.persistSystem(notice, MessageVisibility.UserOnly);
  }

  private visibleHistoryTextMatches = (
    predicate: (text: string) => boolean
  ): boolean => {
    const history = this.params.getConversationHistory();
    // LLM-only rows only: a user message can quote a reminder verbatim.
    return history
      .slice(resolveSummarySuffixStart(history, this.lastSummaryRef))
      .some(
        (message) =>
          message.visibility === MessageVisibility.LLMOnly &&
          messageTextMatches(message, predicate)
      );
  };

  /**
   * Single write path for the compaction summary refs. Also installs them in
   * the ConversationStateManager, whose summary collapse must never drop an
   * anchor: a dropped anchor forces the fail-open keep-everything boundary in
   * resolveSummarySuffixStart. Adopting a summary starts its discovery epoch,
   * whichever process saved it: the guidelines and skills discovered before
   * it are in the history it replaces.
   */
  private setSummaryRefs(
    refs:
      | {
          sessionId: string;
          latest?: LastSummaryMeta;
          latestLlm?: LastSummaryMeta;
        }
      | undefined
  ): void {
    const latest = refs?.latest;
    const latestLlm = refs?.latestLlm;
    this.summaryRefs = { latest, latestLlm };
    getConversationStateManager().installSummaries(latest, latestLlm);
    if (refs && latest) {
      DynamicContextDiscovery.getInstance().startPostCompactionDiscoveryEpoch(
        refs.sessionId,
        latest.id
      );
    }
  }

  /**
   * Announce the Task subagents the ledger still records as unfinished, the
   * background Execute commands still running whose completions the session
   * is owed, the Script runs still evaluating whose calls precede the
   * boundary, and the queued AskUser sets still awaiting the user, before
   * the first request that uses the boundary — a compaction or a
   * serialization — which just dropped them from the transcript. A Script
   * whose call the boundary kept verbatim is still visible and goes unnamed. Returns whether a reminder was persisted, so the caller
   * can reload the history the request is assembled from.
   *
   * One attempt per boundary: the marker is consumed before the reads, so an
   * empty roster, a failed append and a later turn all leave the state unread
   * rather than announcing again. Work that finished during the compaction is
   * deliberately absent — its completion report reaches this session as an
   * ordinary message. Each later boundary announces afresh, so the rosters
   * survive repeated compactions without riding on every request.
   */
  private async persistCompactionRosterReminders(
    sessionId: string
  ): Promise<boolean> {
    const compactionSummaryId =
      takePendingCompactionRosterAnnouncement(sessionId);
    if (!compactionSummaryId) return false;
    let persisted = false;
    const subagentsReminder = formatActiveSubagentsReminder(
      await readUnfinishedSubagents(sessionId)
    );
    if (subagentsReminder) {
      persisted = await persistLlmOnlyReminder(
        this.params.updateAction,
        subagentsReminder,
        {
          compactionSummaryId,
          messageId: activeSubagentsReminderMessageId(compactionSummaryId),
        }
      );
    }
    const agentsReminder = await readHackbotLeadRosterReminder();
    if (agentsReminder) {
      const persistedAgents = await persistLlmOnlyReminder(
        this.params.updateAction,
        agentsReminder,
        {
          compactionSummaryId,
          messageId: `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}workstream-agents__${compactionSummaryId}`,
        }
      );
      persisted = persisted || persistedAgents;
    }
    const preCompactReminder = takePendingPreCompactReminder(sessionId);
    if (preCompactReminder) {
      const persistedBrief = await persistLlmOnlyReminder(
        this.params.updateAction,
        preCompactReminder,
        {
          compactionSummaryId,
          messageId: `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}hb-precompact-brief__${compactionSummaryId}`,
        }
      );
      persisted = persisted || persistedBrief;
    }
    // Peek rather than construct: a session that never ran a Script must not
    // start the coordinator just to learn that nothing is running.
    const runningScripts =
      getScriptRunsIfStarted()?.runningScripts(sessionId) ?? [];
    const history =
      runningScripts.length > 0 ? this.params.getConversationHistory() : [];
    const scriptsReminder = formatRunningScriptsReminder(
      scriptsSummarizedAway(
        runningScripts,
        history,
        resolveSummarySuffixStart(history, this.lastSummaryRef)
      ),
      Date.now(),
      isFusionContextSession(getSessionService())
    );
    if (scriptsReminder) {
      const persistedScripts = await persistLlmOnlyReminder(
        this.params.updateAction,
        scriptsReminder,
        {
          compactionSummaryId,
          messageId: runningScriptsReminderMessageId(compactionSummaryId),
        }
      );
      persisted = persisted || persistedScripts;
    }
    const executesReminder = formatRunningBackgroundExecutesReminder(
      backgroundProcessTracker.getOwedCompletionWakes(sessionId),
      Date.now()
    );
    if (executesReminder) {
      const persistedExecutes = await persistLlmOnlyReminder(
        this.params.updateAction,
        executesReminder,
        {
          compactionSummaryId,
          messageId: backgroundExecutesReminderMessageId(compactionSummaryId),
        }
      );
      persisted = persisted || persistedExecutes;
    }
    const queuedAskUserReminder =
      takeQueuedAskUserCompactionReminder(sessionId);
    if (queuedAskUserReminder) {
      const persistedQueuedAskUser = await persistLlmOnlyReminder(
        this.params.updateAction,
        queuedAskUserReminder,
        {
          compactionSummaryId,
          messageId: queuedAskUserReminderMessageId(compactionSummaryId),
        }
      );
      persisted = persisted || persistedQueuedAskUser;
    }
    return persisted;
  }

  /**
   * Brings the session's shared folder up to date for the next request: the
   * Mission attach starts, without being awaited so a slow context host never
   * delays a request, and the attached copies refresh.
   */
  private async syncSharedFolder(sessionId: string): Promise<void> {
    const spaceSync = getSpaceSyncService();
    void spaceSync.prepareMissionSession(sessionId);
    await spaceSync.refreshAttachedSpaces(sessionId);
  }

  /**
   * The open-file reminder for a user's message, or null when nothing is open
   * or the open file is the one last announced after the latest summary. A
   * file the client sent with the message wins over the IDE's focus unless
   * its path is empty or too long to announce.
   */
  private getOpenFileReminder(
    appActiveFile: AddUserMessageParams['activeFile'],
    history: FactoryDroidMessage[]
  ): string | null {
    const appFile =
      appActiveFile?.path &&
      appActiveFile.path.length <= APP_OPEN_FILE_MAX_PATH_LENGTH
        ? appActiveFile
        : undefined;
    const ideState = appFile ? undefined : this.params.getIdeState?.();
    const openFileMessage = appFile
      ? formatIdeContextMessage(appFile, null, OpenFileReminderSource.App)
      : formatIdeContextMessage(
          ideState?.activeFile ?? null,
          ideState?.activeFileSelection,
          OpenFileReminderSource.Ide
        );
    if (!openFileMessage) return null;
    const reminder = wrapInSystemReminder(`\n${openFileMessage}\n`);
    return reminder ===
      findLatestOpenFileReminderAfterSummary(history, this.lastSummaryRef)
      ? null
      : reminder;
  }

  /**
   * Tells the model its shared folder's state with an append-only reminder
   * whenever that differs from the last one in the active transcript. The
   * system prompt describes shared folders only in text that never changes:
   * rebuilding it mid-session would change the prompt prefix that cached and
   * replayed reasoning is bound to.
   * Comparing against the transcript, not memory, gives a new session the
   * state in its first request and re-announces it after compaction removed
   * the last notice. A request-boundary reminder, persisted after the
   * submitted messages so the transcript keeps the order the model saw.
   */
  private async persistSharedFolderNotice(sessionId: string): Promise<void> {
    if (omitsWorkstreamExtras()) return;
    const history = this.params.getConversationHistory();
    const notice = getSpaceSyncService().planSharedFolderNotice(
      sessionId,
      getSessionService().getCurrentSessionTags(),
      findLatestSharedFolderNoticeKey(
        history.slice(resolveSummarySuffixStart(history, this.lastSummaryRef))
      )
    );
    if (!notice) return;
    await persistLlmOnlyReminder(this.params.updateAction, notice.text, {
      compactionSummaryId: this.lastSummaryRef?.id,
      messageId: notice.messageId,
    });
  }

  /**
   * Runs `wait` under a signal the turn's stop aborts, already aborted when
   * the turn has stopped.
   */
  private async untilTurnStop<T>(
    wait: (stopped: AbortSignal) => Promise<T>
  ): Promise<T> {
    const stop = new AbortController();
    this.turnStopWaitRef = stop;
    if (this.turnStopRequested) stop.abort();
    try {
      return await wait(stop.signal);
    } finally {
      if (this.turnStopWaitRef === stop) this.turnStopWaitRef = null;
    }
  }

  private async persistMissionMachinesNotice(sessionId: string): Promise<void> {
    await this.untilTurnStop((stopped) =>
      this.persistMissionMachinesNoticeUntil(sessionId, stopped)
    );
  }

  private async persistMissionMachinesNoticeUntil(
    sessionId: string,
    stopped: AbortSignal
  ): Promise<void> {
    const sessionService = getSessionService();
    // An edit that added machines back owes its notice before any state
    // notice, which can't show a removal that came and went.
    const enforcer = getMissionMachineRemovalEnforcer();
    for (const notice of enforcer.getAddedBackNotices(sessionId)) {
      const persisted = await persistLlmOnlyReminder(
        this.params.updateAction,
        notice.text,
        {
          sessionId,
          compactionSummaryId: this.lastSummaryRef?.id,
          messageId: notice.messageId,
        }
      );
      if (
        persisted ||
        sessionService.hasPersistedMessage(notice.messageId, sessionId)
      ) {
        enforcer.acknowledgeAddedBackNotice(notice.messageId);
      }
    }
    this.syncMissionMachinesPromptBaseline(sessionId);
    // Planning can wait for repository reads. A machine edit made meanwhile
    // is planned again rather than announcing the state it replaced.
    for (
      let attempt = 0;
      attempt < MISSION_MACHINES_NOTICE_PLAN_ATTEMPTS &&
      !stopped.aborted &&
      // Reading the baseline captures one for the session the service holds.
      sessionService.getCurrentSessionId() === sessionId;
      attempt++
    ) {
      const tags = sessionService.getCurrentSessionTags();
      const current = getMissionV2SessionTagMetadata(tags);
      if (!isMissionV2Lead(current)) return;
      // Its Machines section says every agent runs here, whatever the tag lists.
      if (getSpaceSyncService().isOneMachineOrchestrator(sessionId, tags)) {
        return;
      }
      const baseline = sessionService.getMissionMachinesPromptBaseline();
      if (!baseline) return;
      const history = this.params.getConversationHistory();
      let notice: Awaited<ReturnType<typeof planMissionMachinesNotice>>;
      try {
        // A stop ends only this wait: the repository read it waits on is
        // shared and keeps filling the cache.
        notice = await raceWithAbort(
          planMissionMachinesNotice({
            current,
            orchestratorMachineName: getMissionOrchestratorMachineName(
              current.kind === MissionV2SessionKind.Orchestrator ? current : {},
              getLocalMachineName()
            ),
            baseline,
            previousKey: findLatestMissionMachinesNoticeKey(
              history.slice(
                resolveSummarySuffixStart(history, this.lastSummaryRef)
              )
            ),
          }),
          stopped
        );
      } catch (error) {
        if (stopped.aborted) return;
        throw error;
      }
      const latest = getMissionV2SessionTagMetadata(
        sessionService.getCurrentSessionTags()
      );
      if (
        latest?.kind === MissionV2SessionKind.Orchestrator &&
        missionMachinesStateKey(latest) !== missionMachinesStateKey(current)
      ) {
        continue;
      }
      // A stop can land once planning has answered.
      if (!notice || stopped.aborted) return;
      await persistLlmOnlyReminder(this.params.updateAction, notice.text, {
        sessionId,
        compactionSummaryId: this.lastSummaryRef?.id,
        messageId: notice.messageId,
      });
      return;
    }
  }

  /**
   * A compaction summary drops the machines notices sent before it, so an
   * orchestrator's Machines section is captured again at each new summary
   * and shows the machines in effect from there.
   */
  private syncMissionMachinesPromptBaseline(sessionId: string): void {
    getSessionService().syncMissionMachinesPromptBaseline(
      this.lastSummaryRef?.id,
      sessionId
    );
  }

  /**
   * Tells a Missions 2.0 orchestrator or agent its workstream title with an
   * append-only reminder whenever it differs from the last one in the active
   * transcript. The title is generated while the first request is in flight
   * and can be renamed later, so it stays out of the system prompt, whose
   * every change rewrites the whole cached prefix. The workstream is named by
   * its orchestrator, which for an orchestrator's side chat is the main
   * session it was forked from.
   */
  private async persistWorkstreamTitleNotice(sessionId: string): Promise<void> {
    const sessionService = getSessionService();
    const tags = sessionService.getCurrentSessionTags();
    const identity = getMissionV2SessionTagMetadata(tags);
    let titleSessionId: string;
    if (identity?.kind === MissionV2SessionKind.Orchestrator) {
      titleSessionId =
        (isSideChatSession() && sessionService.getBtwSourceSessionId()) ||
        sessionId;
    } else if (
      identity?.kind === MissionV2SessionKind.Agent &&
      !isTopLevelSessionAgent(identity, tags)
    ) {
      // An orchestrator on another machine has no local session to read a
      // title from; its agents rely on the opening message's context.
      titleSessionId = identity.missionId;
    } else {
      return;
    }
    const history = this.params.getConversationHistory();
    const notice = planWorkstreamTitleNotice({
      title: sessionService.getSessionTitle(titleSessionId),
      previousKey: findLatestWorkstreamTitleNoticeKey(
        history.slice(resolveSummarySuffixStart(history, this.lastSummaryRef))
      ),
    });
    if (!notice) return;
    await persistLlmOnlyReminder(this.params.updateAction, notice.text, {
      compactionSummaryId: this.lastSummaryRef?.id,
      messageId: notice.messageId,
    });
  }

  /**
   * Stores the Auto Model upgrade nudge the retained transcript is owed and
   * reports whether it did. Called before a request is assembled, so the
   * request that first carries the nudge reads it from the transcript and
   * every later request finds it in the same place.
   */
  private async persistUpgradeNudge(sessionId: string): Promise<boolean> {
    const history = this.params.getConversationHistory();
    const nudge = await planUpgradeNudge(
      history.slice(resolveSummarySuffixStart(history, this.lastSummaryRef))
    );
    if (!nudge) return false;
    const stored = await persistLlmOnlyReminder(
      this.params.updateAction,
      nudge.text,
      {
        compactionSummaryId: this.lastSummaryRef?.id,
        messageId: nudge.messageId,
        sessionId,
      }
    );
    if (stored) {
      logInfo('[Model-Router] Injected upgrade nudge', {
        sessionId,
        reason: 'stuck_phrase',
      });
    }
    return stored;
  }

  /**
   * The Auto Model router's view of the transcript: the full history plus
   * the compaction boundary the request itself is assembled from, so the
   * classifier reads the same summary the model reads and only counts media
   * the model can still see. The summary text comes from the LLM summary
   * only: a provider-switch serialization is a transcript re-encoding, not
   * a digest, while its anchor still bounds the media the request carries.
   */
  private buildRouterPrimeInput(sessionId: string) {
    const conversationHistory = this.params.getConversationHistory();
    return {
      conversationHistory,
      sessionId,
      routing: buildCliModelRoutingDeps(),
      conversationSummary: this.lastLlmSummaryRef?.text,
      summarySuffixStart: resolveSummarySuffixStart(
        conversationHistory,
        this.lastSummaryRef
      ),
    };
  }

  /**
   * Refuses a visible user message that alone exceeds the window of the model
   * its turn dispatches to: the first request would fail at the context limit
   * and compaction would keep only a fraction of the message. Returns the
   * refusal when refused. A queued AskUser record's set is asked again, and
   * its next record reuses the id, so that refusal is resendable. Routing
   * calls the Auto Model classifier, so a turn the disk refused does not
   * route: it is refused only for what no routing can change, and its stored
   * message is checked again on retry.
   */
  private async refuseOversizedUserMessage(
    message: FactoryDroidMessage,
    requestId: string | undefined,
    { mayRoute }: { mayRoute: boolean }
  ): Promise<SubmittedMessageTooLargeError | undefined> {
    if (!isVisibleUserMessage(message)) return undefined;
    const oversized = await this.findOversizedUserMessage(message, mayRoute);
    if (!oversized) return undefined;
    logWarn('[Agent] Refused a user message larger than the model window', {
      modelId: oversized.modelId,
      tokens: oversized.tokens,
      limit: oversized.limit,
    });
    const refusal = new SubmittedMessageTooLargeError(
      formatUserMessageTooLargeNotice(oversized),
      {
        messageId: message.id,
        requestId,
        resendable: isAskUserAnswerRecord({ messageId: message.id }),
      }
    );
    this.refuseSubmittedMessage(refusal);
    return refusal;
  }

  /**
   * Whether no UserPromptSubmit hook is asked about a message taken from the
   * queue: one that is no user request, a queued AskUser record, or one the
   * session already stores.
   */
  private asksNoPromptHook(
    queued: QueuedUserMessageRunParams,
    messageId: string
  ): boolean {
    return (
      !isUserRequest(queued) ||
      isAskUserAnswerRecord({ messageId }) ||
      getSessionService().hasPersistedMessage(messageId)
    );
  }

  /**
   * Admits a message taken from the queue just before it enters the
   * transcript, as the UserPromptSubmit hooks of the session current as it
   * leaves the queue decide under the turn's stop. Resolves the admission, or
   * null once the message is refused: a block hands it back with the hooks'
   * reason, and a stop does with it what {@link stoppedPromptDisposition}
   * says, as the stop does with the same prompt still queued. A message that
   * is no user request, a queued AskUser record, one the session already
   * stores, or one a hook would see but the session's organization would
   * refuse to save is admitted with nothing run: its save refuses it.
   */
  private async admitTakenMessage(
    queued: QueuedUserMessageRunParams,
    messageId: string
  ): Promise<PromptSubmitAdmission | null> {
    if (
      this.asksNoPromptHook(queued, messageId) ||
      (!skipsPromptSubmitHooks() &&
        (await getSessionService().refusesMessageForActiveOrganization({
          id: messageId,
          role: queued.role ?? MessageRole.User,
        })))
    ) {
      return { hookContext: undefined };
    }
    const decision = await this.untilTurnStop((abortSignal) =>
      decideUserPromptSubmit({
        sessionId: getSessionService().getCurrentSessionId() ?? 'unknown',
        messageId,
        prompt: queued.asSent?.text ?? queued.text,
        hasImages:
          (queued.images?.length ?? 0) > 0 ||
          queued.content?.some(
            ({ type }) => type === MessageContentBlockType.Image
          ) === true,
        abortSignal,
      })
    );
    let refusal: {
      notice: string;
      decision: SubmittedPromptRefusedError['decision'];
    };
    switch (decision.kind) {
      case 'admitted':
        return { hookContext: decision.hookContext };
      case 'blocked':
        refusal = {
          notice: blockedSubmissionNotice(decision.reason),
          decision: { kind: 'blocked', reason: decision.reason },
        };
        break;
      case 'stopped': {
        const disposition = stoppedPromptDisposition({
          messageId,
          sender: queued.sender,
          userMessageSource: queued.userMessageSource,
          queuePlacement: queued.asSent?.queuePlacement,
        });
        if (disposition === StoppedPromptDisposition.Persist) {
          return { hookContext: undefined };
        }
        refusal = {
          notice: getI18n().t('common:appMessages.requestCancelledByUser'),
          decision: { kind: 'stopped', disposition },
        };
        break;
      }
      default:
        return assertNever(decision);
    }
    this.refuseSubmittedMessage(
      new SubmittedPromptRefusedError(refusal.notice, {
        messageId,
        requestId: queued.requestId,
        decision: refusal.decision,
      })
    );
    return null;
  }

  /**
   * An Auto Model turn that has not routed yet admits a message every
   * candidate can hold and refuses one none can. Anything between routes the
   * turn first, with the message in the history the classifier reads, so the
   * check reads the model the turn will use.
   */
  private async findOversizedUserMessage(
    message: FactoryDroidMessage,
    mayRoute: boolean
  ): Promise<OversizedUserMessage | undefined> {
    const tokens = estimateMessageInputTokens(message);
    const routerModelId = getUnprimedFactoryRouterModel();
    if (!routerModelId) return findTurnModelWindowOverflow(tokens);

    const windows = getFactoryRouterCandidateInputWindows(routerModelId);
    if (windows.length === 0 || tokens <= Math.min(...windows)) {
      return undefined;
    }
    const largestWindow = Math.max(...windows);
    if (tokens > largestWindow) {
      return { tokens, limit: largestWindow, modelId: routerModelId };
    }
    if (!mayRoute || !(await this.primeRouterWithMessage(message))) {
      return undefined;
    }
    const oversized = findTurnModelWindowOverflow(tokens);
    // The pick was classified on a message the session will not keep.
    if (oversized) getSessionService().clearEffectiveFactoryRouterModel();
    return oversized;
  }

  /** Returns whether the router cached a pick. */
  private async primeRouterWithMessage(
    message: FactoryDroidMessage
  ): Promise<boolean> {
    const sessionService = getSessionService();
    const sessionId = sessionService.getCurrentSessionId();
    // Without a session there is no pick to cache; the message is admitted.
    if (!sessionId) return false;
    const primeInput = this.buildRouterPrimeInput(sessionId);
    try {
      await sessionService.primeForMessage({
        ...primeInput,
        conversationHistory: [...primeInput.conversationHistory, message],
      });
    } catch (error) {
      // Only FactoryRouterUnavailableError escapes priming, and the turn's
      // own priming surfaces it to the user.
      logWarn('[Agent] Auto Model routing failed before the size check', {
        sessionId,
        cause: error,
      });
      return false;
    }
    return sessionService.getEffectiveFactoryRouterModel() !== undefined;
  }

  async loadConversationHistoryFromSession(
    session: DroidSession
  ): Promise<void> {
    // Summary refs (and with them anchor protection) must be installed
    // before the load-time collapse below: protection only prevents future
    // drops, so installing it afterwards can delete an anchor and force the
    // fail-open keep-everything boundary in resolveSummarySuffixStart. On
    // failure, keep the previous refs rather than clearing protection.
    try {
      this.setSummaryRefs({
        sessionId: session.id,
        ...(await loadLastSummaryMetas(getSessionService(), session.id)),
      });

      if (this.lastSummaryRef) {
        logInfo('[Compaction] Loaded latest compaction summary', {
          summaryMessageId: this.lastSummaryRef.id,
          index: this.lastSummaryRef.anchorIndex,
          messageId: this.lastSummaryRef.anchorId,
          tokens: this.lastSummaryRef.tokens,
          numMessagesRemoved: this.lastSummaryRef.removedCount,
          type: this.lastSummaryRef.summaryKind,
        });
      }
    } catch {
      logWarn(
        '[Compaction] Failed to load latest compaction summary; keeping previous summary refs'
      );
    }

    this.params.loadConversationHistory(session.messages);
    logInfo('[Agent] Loaded session history', {
      sessionId: session.id,
      length: session.messages.length,
    });

    this.setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        lastTokenUsage: undefined,
      },
    }));
  }

  get prepareMessagesWithCaching() {
    return this.llmCore.prepareMessagesWithCaching;
  }

  get createSystemMessage() {
    return this.llmCore.createSystemMessage;
  }

  /**
   * Resolve the display name for a model, accounting for custom/BYOK models.
   */
  private resolveModelDisplayName(model: string): string {
    const customModels = getSettingsService().getCustomModels();
    const customModel = findCustomModel(model, customModels);
    const modelConfig = getTuiModelConfig(model);
    return (
      customModel?.displayName ??
      customModel?.model ??
      modelConfig.displayName ??
      model
    );
  }

  // ── Helper for confirmation status ──

  private updateAgentStatusForConfirmation(
    hasPendingConfirmation: boolean,
    currentState: AgentStatusState
  ): void {
    if (
      hasPendingConfirmation &&
      currentState !== AgentStatusState.ToolConfirmation
    ) {
      this.setState((prev) => ({
        ...prev,
        status: {
          ...prev.status,
          state: AgentStatusState.ToolConfirmation,
        },
      }));
    } else if (
      !hasPendingConfirmation &&
      currentState === AgentStatusState.ToolConfirmation
    ) {
      this.setState((prev) => ({
        ...prev,
        status: {
          ...prev.status,
          state: AgentStatusState.ExecutingTool,
        },
      }));
    }
  }

  private setAgentIdle(): void {
    this.runningRef = false;
    // Terminal Idle working state is NOT published here. The loop ends before
    // the turn's durable completion (turn-completion persistence, mission
    // stamping, message-event collection), so publishing Idle from inside the
    // loop lets a client observe a settled-looking session whose lifecycle is
    // still committing. sharedAgentRunner's settle point owns the single
    // terminal publication, after AgentTurnCompleted is durably emitted.
    getSessionService().syncDroidStatusToCloud(DroidExecutionStatus.Idle, null);
  }

  /**
   * Turn-end LocalSignals signal. The per-TodoWrite signal fires when items are
   * marked completed; this covers the inverse gap: the agent finished its
   * user-facing turn while the plan still has pending/in-progress items (it
   * stopped after marking the last item in_progress, left a trailing
   * verify/review item open, or otherwise considered the work done without
   * closing the plan). The todo-completion reminder having fired this run means
   * the agent concluded the turn against an open plan and was nudged anyway, so
   * a still-pending plan here is a genuine "finished, not 100% complete" end.
   * Fire-and-forget; the server gates org opt-in.
   */
  private maybeTriggerTodoCompletionAtTurnEnd(
    progressOutcome: AgentPhaseOutcome | null,
    todoCompletionReminderSent: boolean
  ): void {
    try {
      if (progressOutcome !== AgentPhaseOutcome.Success) return;
      if (!todoCompletionReminderSent) return;

      const sessionService = getSessionService();
      const sessionId = sessionService.getCurrentSessionId();
      if (!sessionId) return;

      const todoState = sessionService.getLatestTodoState();
      if (!todoState || !hasPendingTodos(todoState.todos)) return;

      getLocalSignalsService().trigger({
        sessionId,
        messages: this.params.getConversationHistory(),
        triggerReason: 'todo_completion',
      });
    } catch {
      // Signalling must never interfere with agent loop teardown.
    }
  }

  // ── Token limit choice handlers ──

  async handleTokenLimitChoice(
    action: 'droidCore' | 'extraUsage' | 'openBilling' | 'cancel'
  ): Promise<void> {
    const recommendedModel = this._tokenLimitChoice?.recommendedCoreModel;
    const canManageOverage = this._tokenLimitChoice?.canManageOverage;
    this.setTokenLimitChoice(null);

    const message = await handleTokenLimitAction(action as TokenLimitAction, {
      recommendedCoreModel: recommendedModel,
      canManageOverage,
      onMessage: (msg) => this.persistSystem(msg),
    });
    this.persistSystem(message);
  }

  dismissTokenLimitChoice(): void {
    this.setTokenLimitChoice(null);
  }

  /** Saves a record the turn cannot go on without ({@link TurnRecordNotSavedError}). */
  private async saveTurnRecord<T>(save: () => Promise<T>): Promise<T> {
    try {
      return await save();
    } catch (error) {
      // A Stop rejects a save with its abort reason, an error named
      // AbortError; in a run a Stop was requested for, that ends the turn
      // cancelled. Any other refusal is a failed save, whatever its text says.
      throw this.turnStopRequested &&
        error instanceof Error &&
        error.name === 'AbortError'
        ? error
        : new TurnRecordNotSavedError(error);
    }
  }

  private async appendTurnRecord(
    message: FactoryDroidMessage
  ): Promise<AppendMessageToSessionResult> {
    const result = await this.saveTurnRecord(() =>
      getSessionService().appendMessage(message, {
        compactionSummaryId: this.lastSummaryRef?.id,
      })
    );
    if (result.appended && message.role === MessageRole.Assistant) {
      this.params.onAssistantMessageAppended?.();
    }
    return result;
  }

  /**
   * Run a batch of tool_use items and persist the resulting tool-result message.
   * Used both by the normal agent loop iteration and by the resume-after-interrupt
   * path, so that both flows share identical state transitions and persistence.
   */
  private async executeToolsAndPersist(
    toolUses: ToolUseItem[],
    assistantMessageId: string,
    sessionId: string,
    // The response the calls came from, with the tools its request offered.
    // Absent when the batch replays calls a resume found pending: their
    // advertisement is gone, so MCP fails closed rather than reading old
    // names against a new catalog.
    response?: {
      advertisedMcpTools: AdvertisedMcpTools;
    }
  ): Promise<{
    wasCancelled: boolean;
    permissionRejected: boolean;
    shouldStopAfterTools: boolean;
    specHandoffPayload: ApprovedSpecNewSessionPayload | undefined;
    toolResultSignature: string | null;
    pluginSetupReminder: string;
  }> {
    this.setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        state: AgentStatusState.ExecutingTool,
        invokingTools: false,
      },
    }));

    getSessionController().setWorkingState(DroidWorkingState.ExecutingTool);

    const publication = new AbortController();
    let publicationFinished = false;
    const toolSequenceSpan = startToolSequence(sessionId, toolUses.length);
    try {
      const {
        results: toolResults,
        wasCancelled,
        permissionRejected,
        shouldStopAfterTools,
        specHandoffPayload,
        llmOnlyReminders,
        hookTurnEnd,
      } = await this.toolExecutor.executeTools(
        toolUses,
        assistantMessageId,
        publication.signal,
        response?.advertisedMcpTools ?? new Map(),
        !response
      );

      if (permissionRejected) {
        this._endedDueToPermissionRejection = true;
      }

      // Client mirrors key this tool message on the in-memory id, so it must
      // be reused here.
      const toolResultMessage: FactoryDroidMessage = {
        id: this.params.getLastToolMessageId() || generateUUID(),
        role: MessageRole.Tool,
        content: toolResults,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      try {
        await this.appendTurnRecord(toolResultMessage);
      } finally {
        agentEventBus.emit(AgentEvent.ToolMessage, {
          message: toolResultMessage,
          sessionId,
        });
        publicationFinished = true;
      }

      // What the batch says to the model alone is stored behind its results
      // and ahead of every ending below: a turn that ends here has still said
      // it. A row enters history once the transcript holds it, under an id no
      // reader takes for a prompt. One the transcript refuses ends the turn,
      // as refused results do, unless a Stop was requested for it: a stopped
      // turn sends no further request, and it stays cancelled.
      for (const text of llmOnlyReminders ?? []) {
        try {
          await this.saveTurnRecord(() =>
            persistTurnRow(
              this.params.updateAction,
              buildLlmOnlyReminder(text),
              { compactionSummaryId: this.lastSummaryRef?.id, sessionId }
            )
          );
        } catch (error) {
          if (this.turnStopRequested) {
            logException(
              error instanceof TurnRecordNotSavedError ? error.refusal : error,
              '[Agent] Failed to persist a batch reminder',
              { sessionId }
            );
          } else {
            throw error;
          }
        }
      }

      // An ending records the turn's outcome, so none is decided before the
      // append above: a call with no saved result runs again on the next load,
      // under a turn that already ended. A failed append ends the turn with
      // its error, leaving the call unanswered for the next load to settle. A
      // hook's end of the turn outranks a spent StructuredOutput budget.
      if (hookTurnEnd) {
        await persistLlmOnlyReminder(
          this.params.updateAction,
          formatHookStopReminder(hookTurnEnd.message),
          { sessionId, compactionSummaryId: this.lastSummaryRef?.id }
        );
        throw hookTurnEnd;
      }
      if (this.structuredOutputObligation?.hasExceededCorrectionBudget()) {
        throw new StructuredOutputError({
          code: StructuredOutputErrorCode.SchemaValidationFailed,
          message:
            'StructuredOutput did not satisfy the configured schema after repeated correction attempts.',
        });
      }

      const pluginSetupReminder = preparePluginSetupReminder();
      const preparedReminder = await prepareDynamicDiscoveryReminder(
        this.visibleHistoryTextMatches
      );
      if (preparedReminder) {
        const persisted = await persistLlmOnlyReminder(
          this.params.updateAction,
          preparedReminder.text,
          {
            compactionSummaryId: this.lastSummaryRef?.id,
          }
        );
        if (persisted) {
          this.noticeSkippedFolders(
            acknowledgeDynamicDiscoveryReminder(preparedReminder)
          );
        }
      }

      return {
        wasCancelled,
        permissionRejected,
        shouldStopAfterTools,
        specHandoffPayload,
        toolResultSignature: computeToolResultSignature(toolUses, toolResults),
        pluginSetupReminder,
      };
    } finally {
      if (!publicationFinished) publication.abort();
      toolSequenceSpan.end();
    }
  }

  private async finalizePluginSetupReminder(
    reminder: string,
    willContinue: boolean
  ): Promise<boolean> {
    if (!reminder) return true;
    if (willContinue) {
      const persisted = await persistLlmOnlyReminder(
        this.params.updateAction,
        reminder,
        {
          compactionSummaryId: this.lastSummaryRef?.id,
          harnessReminder: HarnessReminder.PluginSetup,
        }
      );
      if (!persisted) return false;
    }
    acknowledgePluginSetupReminder();
    return true;
  }

  private async advancePluginSetupReminder(
    pendingReminder: string,
    currentReminder: string
  ): Promise<string> {
    const persisted = await this.finalizePluginSetupReminder(
      pendingReminder || currentReminder,
      true
    );
    return persisted ? '' : pendingReminder || currentReminder;
  }

  // ── Main agent loop ──

  /**
   * Drops the in-flight assistant draft. The callback that owns the discard
   * also tells the client its message is retracted.
   */
  private retractInFlightAssistantMessage(): void {
    this.params.discardInFlightAssistantMessage?.();
  }

  private async sendWithOutputDegenerationRecovery({
    send,
    currentModel,
    retryState,
  }: {
    send: () => Promise<StreamingResult>;
    currentModel: string;
    retryState: OutputDegenerationRetryState;
  }): Promise<StreamingResult | undefined> {
    try {
      const result = await send();
      // A clean send ends the streak, so a later degeneration in the same
      // turn is a fresh draw rather than a repeat of the one just resampled.
      retryState.attempted = false;
      return result;
    } catch (error) {
      if (!(error instanceof LLMOutputDegenerationError)) throw error;

      this.retractInFlightAssistantMessage();
      if (
        retryState.attempted ||
        retryState.resamples >= MAX_OUTPUT_DEGENERATION_RESAMPLES_PER_RUN
      ) {
        logInfo('[Agent] Output degeneration resample budget exhausted', {
          modelId: currentModel,
          attempt: retryState.resamples,
          reason: retryState.attempted ? 'consecutive' : 'run_cap',
        });
        throw error;
      }

      retryState.attempted = true;
      retryState.resamples += 1;
      logInfo('[Agent] Resampling degenerated model output', {
        modelId: currentModel,
        attempt: retryState.resamples,
        size: error.cycleLength,
        count: error.repetitionCount,
      });
      this.setState((prev) => ({
        ...prev,
        status: { ...prev.status, state: AgentStatusState.Thinking },
      }));
      getSessionController().setWorkingState(
        DroidWorkingState.StreamingAssistantMessage
      );
      return undefined;
    }
  }

  // User-driven entry point; runs the agent loop with an explicit user message.
  async runAgentWithUserMessage({
    mcpStatusWarning,
    ...params
  }: UserMessageRunParams &
    Pick<RunAgentMode, 'mcpStatusWarning'>): Promise<boolean> {
    return await this.runAgentInternal({
      kind: AgentTurnKind.User,
      userMessageRun: params,
      mcpStatusWarning,
    });
  }

  /**
   * Pin the conversation to the model that accepted a refused turn.
   *
   * Anthropic's sticky routing is "not consulted on streaming requests", so a
   * streaming client gets no server-side pinning: the content that tripped the
   * classifier stays in history, so every later turn would refuse and retry
   * again. Their guidance for a hand-rolled retry is to "keep using the
   * fallback model for subsequent turns", which is what their SDK middleware
   * does via a per-conversation `BetaFallbackState`.
   *
   * A subagent pins itself for the same reason, and only itself: the session
   * service is scoped to the running session, so the parent's selection is
   * untouched. Only the notice wording differs.
   */
  private commitRefusalRetryModel(args: {
    fromModel: string;
    toModel: string;
  }): void {
    const { fromModel, toModel } = args;
    const isSubagent = this.isSubagentSession();

    // Pin every slot still pointing at the refusing model, mirroring the
    // Droid Core overage swap. Leaving one behind just walks the next turn
    // in that slot into the same classifier. `getSessionService` is scoped
    // to the running session, so a subagent pins itself, not its parent.
    const restore = this.moveRefusedSlots(fromModel, toModel);
    if (restore) {
      getSessionService().setRefusalPin({ fromModel, toModel, restore });
    }

    logWarn('[Agent] Refusal retry succeeded on another model', {
      modelId: fromModel,
      fallbackModelId: toModel,
    });
    this.persistSystem(
      getI18n().t(
        isSubagent
          ? 'errors:agent.refusalRetryLocal'
          : 'errors:agent.refusalRetrySession',
        {
          refusedModel: getModelDisplayName(fromModel),
          retryModel: getModelDisplayName(toModel),
        }
      ),
      MessageVisibility.UserOnly
    );
  }

  /**
   * Return the slots a refusal pinned to the model they held before. The pin
   * exists because the refused content stays in history; once compaction
   * summarizes that history away the reason is gone, the same rule that drops
   * an escalated Auto Model pick. A model selection made since the pin
   * clears it, and a later refusal runs the ladder again.
   */
  private releaseRefusalPin(): void {
    const sessionService = getSessionService();
    const pin = sessionService.getRefusalPin();
    if (!pin) return;
    sessionService.setRefusalPin(undefined);
    // Restores the configured choice, so an Auto Model slot routes again
    // rather than staying on the model it had picked.
    const { model, specModeModel } = pin.restore;
    if (model !== undefined) sessionService.setModel(model);
    if (specModeModel !== undefined) {
      sessionService.setSpecModeModel(specModeModel);
    }

    logInfo('[Agent] Compaction released refusal model pin', {
      modelId: pin.fromModel,
      fallbackModelId: pin.toModel,
    });
    this.persistSystem(
      getI18n().t('errors:agent.refusalPinReleased', {
        refusedModel: getModelDisplayName(pin.fromModel),
      }),
      MessageVisibility.UserOnly
    );
  }

  /**
   * Moves the main and spec-mode slots dispatching `fromModel` to `toModel`.
   * Returns each moved slot's configured model, or undefined when none moved.
   * Effort is left to the setters, which keep a choice the new model supports.
   */
  private moveRefusedSlots(
    fromModel: string,
    toModel: string
  ): RefusalPin['restore'] | undefined {
    const sessionService = getSessionService();
    const restore: RefusalPin['restore'] = {};
    if (sessionService.getModel() === fromModel) {
      restore.model = sessionService.getDisplayModel();
    }
    if (
      sessionService.hasSpecModeModel() &&
      sessionService.getSpecModeModel() === fromModel
    ) {
      restore.specModeModel = sessionService.getDisplaySpecModeModel();
    }
    if (restore.model !== undefined) sessionService.setModel(toModel);
    if (restore.specModeModel !== undefined) {
      sessionService.setSpecModeModel(toModel);
    }
    return (restore.model ?? restore.specModeModel) ? restore : undefined;
  }

  private isSubagentSession(): boolean {
    const tags = getSessionService().getCurrentSessionTags?.() ?? [];
    return hasSubagentSessionTag(tags);
  }

  /**
   * Whether this session must end on the model's own final message, so the
   * loop may not answer itself with a nudge or a catalog follow-up after a
   * completed answer. A one-shot run and a subagent hand that message back as
   * their result (SDK callers and the parent harvest the last assistant
   * text), as do the hosted runs that submit their prompt on spawn: scheduled
   * and desktop automations (tagged `automation`) and auto-run integrations
   * (tagged `remote-delegations`) post the last assistant message as the
   * run's reply, so a post-answer wake would make that reply an answer to a
   * tools-available reminder. A /btw side chat does not own the conversation
   * it inherits, and an externally driven session (recorded replay) cannot
   * answer an unrecorded turn. A turn bound to an output format answers with
   * its structured final message, which a nudge the model answers in prose
   * or a wake that carries no format would supersede; a session whose
   * `initialize_session` configured a StructuredOutput format puts every
   * turn, a wake included, under that tool contract, which a silent answer
   * to an irrelevant catalog update cannot complete.
   */
  private finalMessageIsTheResult(
    outputFormat: OutputFormat | undefined
  ): boolean {
    const tags = getSessionService().getCurrentSessionTags();
    return (
      outputFormat !== undefined ||
      getExecRuntimeConfig().getStructuredOutputFormat() !== null ||
      isExemptFromTodoNudges(tags) ||
      hasAutomationSessionTag(tags) ||
      hasRemoteDelegationsSessionTag(tags) ||
      getDroidRuntimeService().isNonInteractiveCLIMode() ||
      !getExecutionPolicy().allowsLoopGeneratedTurns()
    );
  }

  /**
   * Persist an LLM-only nudge the loop answers itself and mark the loop as
   * thinking. False when the durable append failed or the user stopped the
   * turn, in which case the caller ends the turn instead of sending a request
   * the transcript cannot replay or the user no longer wants.
   * `skipIfLast` reuses an identical nudge that already ends the history
   * instead of appending a second copy under it.
   */
  private async persistLoopNudge(
    text: string,
    harnessReminder: HarnessReminder,
    { skipIfLast = false }: { skipIfLast?: boolean } = {}
  ): Promise<boolean> {
    if (this.turnStopRequested) return false;
    if (
      skipIfLast &&
      historyEndsWithLlmOnlyText(
        this.params.getConversationHistory(),
        text,
        this.lastSummaryRef
      )
    ) {
      logInfo('[Agent] Loop nudge already ends the history, not repeating it');
    } else {
      const persisted = await persistLlmOnlyReminder(
        this.params.updateAction,
        text,
        { compactionSummaryId: this.lastSummaryRef?.id, harnessReminder }
      );
      // The append awaits visibility and credential reads, so a stop can
      // settle while it is pending with nothing in flight for stopAgent() to
      // abort; the latch is the only trace of it, and continuing would
      // restart the loop.
      if (!persisted || this.turnStopRequested) return false;
    }
    this.setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        state: AgentStatusState.Thinking,
      },
    }));
    return true;
  }

  /** Resume pending allow-listed elicitation tools after a daemon respawn. */
  async resumeLoop(
    turnId?: string,
    mcpStatusWarning?: McpStatusWarning
  ): Promise<boolean> {
    const { items, nonResumable } = getResumablePendingToolItems(
      this.params,
      this.isSubagentSession()
    );

    if (nonResumable.length > 0) {
      logInfo('[Agent] Settling non-resumable orphan tool_uses on resume', {
        count: nonResumable.length,
        toolIds: nonResumable.map((t) => t.name),
      });
      this.settlePendingToolCalls(
        nonResumable.map((t) => t.id),
        TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
        // Never the last tool message id: on resume it belongs to the sibling
        // batch about to be replayed, and two appends under one id collide.
        generateUUID()
      );
    }

    if (items.length === 0) {
      return true;
    }

    logInfo('[Agent] Resuming pending resumable tools', {
      count: items.length,
      toolIds: items.map((t) => t.name),
    });

    // Avoid re-playing the awaiting-input sound for auto-resumed prompts.
    this.toolExecutor.setSuppressNextAwaitingSound(true);

    return await this.runAgentInternal({
      kind: AgentTurnKind.Resume,
      pendingToolUseItems: items,
      turnId,
      mcpStatusWarning,
    });
  }

  // Shared loop used by user-message and resume entry points.
  // Private so callers must go through runAgentWithUserMessage() or resumeLoop()
  // and cannot accidentally trigger a resume by calling a no-arg public method.
  // `stopGeneration` is the stop generation the run's stops are read from.
  // An entry point's call joins it before the first await, since a host
  // sends its early stop as soon as it holds the promise; a recursion passes
  // its run's (continueTurn).
  private async runAgentInternal(
    mode: RunAgentMode,
    stopGeneration = this.openStopGeneration
  ): Promise<boolean> {
    await getSessionController().waitForConnectorToolCatalogRefresh();
    const userMessageRun =
      mode.kind === AgentTurnKind.User ? mode.userMessageRun : null;

    const message = userMessageRun?.message ?? '';
    const content = userMessageRun?.content;
    const images = userMessageRun?.images;
    const additionalContentBlocks = userMessageRun?.additionalContentBlocks;
    const files = userMessageRun?.files;
    const hookContext = userMessageRun?.hookContext;
    const messageId = userMessageRun
      ? (userMessageRun.messageId ?? generateUUID())
      : undefined;
    const logicalTurnId =
      messageId ??
      (mode.kind === AgentTurnKind.Resume
        ? (mode.turnId ??
          mode.pendingToolUseItems.find((item) => item.turnId)?.turnId)
        : undefined);
    const requestId = userMessageRun?.requestId;
    const role = userMessageRun?.role;
    const visibility = userMessageRun?.visibility;
    const sender = userMessageRun?.sender;
    const author = userMessageRun?.author;
    const mentions = userMessageRun?.mentions;
    const docCommentThread = userMessageRun?.docCommentThread;
    const literalText = userMessageRun?.literalText;
    const boundSessionId = userMessageRun?.boundSessionId;
    const replyTo = userMessageRun?.replyTo;
    let userMessageSource = userMessageRun?.userMessageSource;
    const sessionService = getSessionService();
    // A held model-only delivery was served once its turn left a durable
    // outcome. Without one nothing shows a model read it, so it runs on the
    // history holding it. A visible message always runs: an answer is owed.
    // A queued AskUser record is the exception: its wake turn starts only
    // after the record was persisted on its own.
    if (
      (visibility === MessageVisibility.LLMOnly ||
        isAskUserAnswerRecord({ messageId: userMessageRun?.messageId })) &&
      userMessageRun?.messageId !== undefined &&
      sessionService.hasPersistedMessage(userMessageRun.messageId) &&
      (await sessionService.hasAgentTurnOutcome({
        turnId: userMessageRun.messageId,
      }))
    ) {
      return true;
    }
    const preparedUserMessage = userMessageRun
      ? prepareUserMessageContent({
          text: message,
          content,
          images,
          files,
          sessionTags: sessionService.getCurrentSessionTags(),
          additionalContentBlocks,
        })
      : undefined;

    let finalStructuredOutputObligation: StructuredOutputObligation | undefined;

    this._endedDueToPermissionRejection = false;
    this._endedEarlyForInsufficientPermission = false;
    this._hookStop = undefined;
    this._endedCancelled = false;

    if (this.runningRef) {
      logException(
        new MetaError('Concurrent runAgent invocation prevented'),
        '[Agent] runAgent called while another run is in-flight'
      );
      return false;
    }
    this.runStopGeneration = stopGeneration;
    // The client's armed abort is for the stops this run counts. One armed
    // by a stop before this call came after an earlier run's last request,
    // and would cancel a request no stop is for. A refused or served call
    // returns above, so it never withdraws the abort of the run in progress.
    // A run its stop generation already stopped keeps the latch, so its
    // wrap-up writes still fail fast on a full disk.
    if (!this.turnStopRequested) {
      this.llmCore.clearPendingAbort();
      sessionService.beginMessageWrites();
    }
    // A Stop-hook, continuation or queued-message recursion is a new run, so
    // the turn's record reads the run that ended it. Reset only past the two
    // early returns above, so neither a held message already served nor a
    // refused concurrent call clears what the running or last run recorded.
    this.turnExit = { stopHookDecision: StopHookDecision.None };
    // A user turn withdraws the session's armed tool-catalog wake
    // unconditionally (its own snapshot sees whatever settled). A wake turn
    // may run only while its own arm is still pending, so a stop or a newer
    // turn during its delivery drops it here; it takes only that arm, never
    // one a later turn has since set.
    const currentSessionIdAtStart = sessionService.getCurrentSessionId();
    const armedWake = currentSessionIdAtStart
      ? armedLateToolCatalogWake(currentSessionIdAtStart)
      : null;
    const wake = userMessageRun?.lateToolCatalogWake;
    if (wake !== undefined && armedWake?.turnId !== wake.turnId) {
      logInfo('[Agent] Dropping a tool catalog wake no turn waits on', {
        sessionId: currentSessionIdAtStart ?? undefined,
        source: wake.source,
      });
      this.turnExit.ending = AgentTurnEnding.CatalogWakeDropped;
      return false;
    }
    if (currentSessionIdAtStart) {
      takeLateToolCatalogWake(currentSessionIdAtStart);
    }
    // Past the returns above, which are no run and must leave the run in
    // progress its request, and before the next await.
    dropPendingSessionCompressRequests();
    const providerRoutingTurnId =
      userMessageRun?.providerRoutingTurnId ??
      (wake ? (armedWake?.providerRoutingTurnId ?? wake.turnId) : undefined) ??
      logicalTurnId ??
      generateUUID();
    // The wake turn consumes the connector resolution that earned it; the
    // exec runner's pre-turn gate resolves under this same key.
    const catalogTurnId =
      messageId !== undefined
        ? lateToolCatalogTurnId(messageId, wake)
        : logicalTurnId;

    // Cached billing-limits fetch, populated by the mission gate below and
    // reused by the 402-fallback snapshot later in this method to avoid a
    // duplicate `/api/billing/limits` request per turn.
    let billingLimitsRaw: BillingLimitsFetchResult | null = null;

    // Enforce mission access policy before any LLM work.
    // Checked on every turn so that mid-session policy changes take effect
    // and resumed mission sessions are also gated.
    {
      const svc = getSessionService();
      const tags = svc.getCurrentSessionTags?.();
      if (
        !hasMissionV2SessionTag(tags) &&
        (svc.isMissionMode() ||
          isMissionOrchestratorSession(tags) ||
          isMissionWorkerSession(tags))
      ) {
        const orgAccess = await getSettingsService().getOrgAccessSettings();
        if (!orgAccess.verified) {
          this.persistSystem(
            ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE,
            MessageVisibility.UserOnly
          );
          this.turnExit.ending = AgentTurnEnding.MissionAccessDenied;
          return false;
        }
        const { missionPolicy } = orgAccess;
        const user = missionPolicy?.restrictedAccess
          ? await getAuthedUser(getRuntimeAuthConfig())
          : undefined;

        // Evaluate both dimensions (org restriction + overage preference) via
        // the shared evaluator. Blocks surface as a UserOnly system message
        // (same pattern used for LLM/API errors below) so they render inline
        // in the chat log instead of flowing through the ERROR notification
        // path.
        billingLimitsRaw = await fetchBillingLimitsRaw();
        const access = evaluateMissionAccess({
          missionPolicy,
          userId: user?.userId,
          overageStatus: deriveOveragePreferenceStatus(billingLimitsRaw),
        });
        if (!access.allowed) {
          this.persistSystem(access.reason, MessageVisibility.UserOnly);
          this.turnExit.ending = AgentTurnEnding.MissionAccessDenied;
          return false;
        }
      }
    }

    const missionTags = getSessionService().getCurrentSessionTags();
    if (hasMissionV2SessionTag(missionTags)) {
      try {
        const hasMissionAttachment = (orchestratorId: string) =>
          getSpaceSyncService().hasMissionAttachment(orchestratorId);
        await assertMissionV2Access();
        await assertWorkstreamReachableHere(missionTags, {
          hasMissionAttachment,
          isSavedHere: (sessionId) => {
            if (this.leadSavedHere !== sessionId) {
              if (!getSessionService().readSavedSessionTagsById(sessionId)) {
                return false;
              }
              this.leadSavedHere = sessionId;
            }
            return true;
          },
        });
        await assertSharedWorkstreamAllowed(missionTags, hasMissionAttachment);
      } catch (error) {
        logWarn('[Agent] Missions 2.0 turn rejected', { cause: error });
        this.persistSystem(
          error instanceof Error
            ? error.message
            : WORKSTREAMS_ACCESS_UNVERIFIED_MESSAGE,
          MessageVisibility.UserOnly
        );
        this.turnExit.ending = AgentTurnEnding.MissionAccessDenied;
        return false;
      }
    }

    this.runningRef = true;
    // Adopted when the loop starts, a resumed turn included, and never
    // between its requests: a start that succeeds mid-turn must not switch
    // this turn's tools to Script.
    sessionService.adoptReplWorkerStart();
    this.ensureMcpAuthReminderWatcher();
    // Every catalog and skills read below, including the ones droid-core makes
    // per request, joins this turn's context; an eager initialize build is
    // adopted here rather than rebuilt.
    const resumedTurnPeople =
      mode.kind === AgentTurnKind.Resume
        ? findResumedTurnPeople(
            this.params.getConversationHistory(),
            logicalTurnId
          )
        : undefined;
    // A run the loop starts itself to continue a turn keeps that turn's
    // origin, and so does a tool-catalog wake, which runs under a message id
    // of its own: it takes the origin from the arm it delivers, read above
    // before the arm was taken. A resumed turn reads its opening message back
    // from history; the caller resuming it did not submit that message, so
    // its surface says nothing about what started the turn.
    const resumedTurnOpener =
      mode.kind === AgentTurnKind.Resume && logicalTurnId !== undefined
        ? this.params
            .getConversationHistory()
            .find((historyMessage) => historyMessage.id === logicalTurnId)
        : undefined;
    const turnOpener = userMessageRun
      ? {
          sender,
          source: userMessageSource,
          authorSource: author?.source,
          role: role ?? MessageRole.User,
          visibility: visibility ?? MessageVisibility.Both,
          caller: getClientRequestAttribution(),
        }
      : resumedTurnOpener && {
          sender: resumedTurnOpener.sender,
          source: resumedTurnOpener.userMessageSource,
          authorSource: resumedTurnOpener.author?.source,
          role: resumedTurnOpener.role,
          visibility: resumedTurnOpener.visibility ?? MessageVisibility.Both,
          caller: undefined,
        };
    const hostTurnId = userMessageRun?.hostTurnId ?? logicalTurnId;
    const turnSessionTags = getSessionService().getCurrentSessionTags();
    const turnIsSideChat = isSideChatSession(turnSessionTags ?? []);
    const usageTurnAttribution: UsageTurnAttribution | undefined =
      userMessageRun?.continuation
        ? userMessageRun.continuation.usageTurnAttribution
        : wake !== undefined && armedWake?.usageTurnAttribution !== undefined
          ? armedWake.usageTurnAttribution
          : logicalTurnId !== undefined
            ? resolveUsageTurnAttribution({
                turnId: logicalTurnId,
                sender: turnOpener?.sender,
                source: turnOpener?.source,
                authorSource: turnOpener?.authorSource,
                isVisiblePrompt:
                  turnOpener !== undefined && isVisibleUserMessage(turnOpener),
                callerSurface: turnOpener?.caller?.requestSurface,
                callerClient: turnOpener?.caller?.client,
                callerExecOutputFormat: turnOpener?.caller?.execOutputFormat,
                tags: turnSessionTags,
              })
            : undefined;
    // The in-memory history is not the whole transcript: a resume loaded
    // with compaction truncation starts at a compaction anchor, and the
    // stretch after it can be all tool results and hidden notices with the
    // user's prompts compacted away before it. That history cannot vouch
    // for the user having spoken; the truncation itself can, since a
    // compaction only ever follows a completed turn.
    const rawConversationHistory = this.params.getRawConversationHistory();
    const hasPriorVisibleUserMessage =
      sessionService.isHistoryTruncatedAtCompaction() ||
      hasVisibleUserMessage(rawConversationHistory);
    // A notice recorded ahead of the first prompt leaves the conversation
    // non-empty without anyone having taken a turn, so the turn that prompt
    // starts is still the session's first.
    const isFirstMessage =
      this.params.isConversationEmpty() || !hasPriorVisibleUserMessage;
    // A retried unfinished opening prompt already persisted its own row under
    // the same `messageId`; exclude it so generated opening turns stay blocked
    // on retry while later follow-up prompts still see the earlier opener.
    const hasPriorVisibleUserMessageBeforeTurn =
      sessionService.isHistoryTruncatedAtCompaction() ||
      rawConversationHistory.some(
        (msg) =>
          (messageId === undefined || msg.id !== messageId) &&
          isVisibleUserMessage(msg)
      );
    const isOpeningTurnForGoal =
      this.params.isConversationEmpty() ||
      !hasPriorVisibleUserMessageBeforeTurn;
    const isModelStartedOpeningTurn =
      Boolean(currentSessionIdAtStart) &&
      messageId === currentSessionIdAtStart &&
      getStartedByTopLevelSessionId(turnSessionTags) !== undefined;
    const isServiceAccountTurn =
      getCachedPrincipalKind() === 'service' && author === undefined;
    const sessionSourcePlatform = sessionService.getSessionSource?.()?.platform;
    const canSetGoalInTurn =
      userMessageRun !== null &&
      userMessageRun.continuation === undefined &&
      wake === undefined &&
      sender === undefined &&
      !turnIsSideChat &&
      !isNonUserGoalSession(turnSessionTags) &&
      !isModelStartedOpeningTurn &&
      !isServiceAccountTurn &&
      !(
        isOpeningTurnForGoal &&
        sessionSourcePlatform !== undefined &&
        GENERATED_SESSION_SOURCES.has(sessionSourcePlatform)
      ) &&
      (userMessageSource === undefined ||
        !GENERATED_SESSION_SOURCES.has(userMessageSource)) &&
      (usageTurnAttribution?.turnTrigger === undefined ||
        !NON_USER_GOAL_TURN_TRIGGERS.has(usageTurnAttribution.turnTrigger)) &&
      isUserRequest({
        role,
        visibility,
        userMessageSource,
        literalText,
      });
    const openedTurnContext = openTurnToolContext(
      logicalTurnId ?? generateUUID(),
      {
        isSideChat: turnIsSideChat,
        messageId: messageId ?? resumedTurnPeople?.messageId,
        goalTurnId: canSetGoalInTurn ? hostTurnId : undefined,
        author: author ?? resumedTurnPeople?.author,
        usageTurnAttribution,
      }
    );
    if (resumedTurnPeople) {
      addTurnContributors(resumedTurnPeople.contributors);
    }

    getSessionService().syncDroidStatusToCloud(
      DroidExecutionStatus.Running,
      process.pid
    );

    const telemetryClient = CliTelemetryClient.getInstance();

    // Initialize LLM clients before each run
    const isInitialized = this.initializeLLMClients();

    if (!isInitialized) {
      const errorMsg = getI18n().t('errors:agent.initFailed');
      this.setState((prev) => ({
        ...prev,
        error: errorMsg,
        // Overwrite, never inherit: this runs before the turn-start reset
        // below, so a leftover reason from the previous turn's failure must
        // not be paired with this turn's unrelated error message.
        errorCompletionReason: undefined,
      }));
      this.persistSystem(errorMsg, MessageVisibility.UserOnly);
      this.setAgentIdle();
      telemetryClient.setModelId(null);
      retireTurnCapture(openedTurnContext);
      this.turnExit.ending = AgentTurnEnding.InitFailed;
      return true;
    }

    // Airgap mode forbids hitting Factory's LLM proxy. If the resolved model
    // is neither BYOK (custom:*) nor a local router, refuse the turn.
    // Routers enforce BYOK-only candidate/classifier admission before dispatch.
    {
      const runtimeAuthCfg = getRuntimeAuthConfig();
      if (runtimeAuthCfg.airgapEnabled) {
        // Check the configured active slot, not a possibly stale cached Auto
        // pick. Priming below revalidates the concrete BYOK destination.
        const turnModelId = sessionService.getDisplayActiveModel();
        if (!isModelAllowedInDeployment({ id: turnModelId ?? '' }, true)) {
          const errorMsg = `Airgap Mode is enabled. Model "${turnModelId ?? 'default'}" routes through Factory's LLM proxy and cannot be used. Configure a BYOK custom model in settings.json to continue. See https://docs.factory.ai/cli/byok/overview`;
          this.setState((prev) => ({
            ...prev,
            error: errorMsg,
            errorCompletionReason: undefined,
          }));
          this.persistSystem(errorMsg, MessageVisibility.UserOnly);
          this.setAgentIdle();
          telemetryClient.setModelId(null);
          this.runningRef = false;
          retireTurnCapture(openedTurnContext);
          this.turnExit.ending = AgentTurnEnding.AirgapModelRefused;
          return true;
        }
      }
    }

    // The one disk admission for every turn this loop runs, recursive and
    // resumed ones included, read before the size check below, whose Auto
    // Model routing is the turn's first inference. Its refusal is raised
    // only once the message is handed to the transcript (see below).
    const diskRefusal = await getDiskAdmission().refusal();
    // A refused turn does no work worth holding for space, so its appends
    // fail at once on the full disk, each with its own error, instead of
    // waiting.
    if (diskRefusal) sessionService.abortMessageWrites(diskRefusal);
    const routerPickBeforeAdmission =
      sessionService.getEffectiveFactoryRouterModel();
    const oversizedMessageRefusal =
      preparedUserMessage &&
      (await this.refuseOversizedUserMessage(
        {
          id: messageId!,
          role: (role as MessageRole) ?? MessageRole.User,
          content: preparedUserMessage.blocks,
          createdAt: 0,
          updatedAt: 0,
          ...(visibility && { visibility: visibility as MessageVisibility }),
        },
        requestId,
        { mayRoute: diskRefusal === undefined }
      ));
    if (oversizedMessageRefusal) {
      this.setState((prev) => ({
        ...prev,
        error: oversizedMessageRefusal.message,
        errorCompletionReason: AgentTurnCompletionReason.PromptRejected,
      }));
      this.setAgentIdle();
      telemetryClient.setModelId(null);
      this.runningRef = false;
      retireTurnCapture(openedTurnContext);
      this.turnExit.ending = AgentTurnEnding.PromptTooLarge;
      return true;
    }

    this.setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        state: AgentStatusState.Thinking,
        invokingTools: false,
      },
      error: null,
      errorCompletionReason: undefined,
    }));
    ghosttyProgressStartIndeterminate();

    let wasCancelled = false;
    let progressOutcome: AgentPhaseOutcome | null = null;
    const structuredOutputMessages: FactoryDroidMessage[] = [];

    sessionService.resetOnboardingTurn();
    let isSpecMode = sessionService.isSpecMode();
    let { modelSetting, modelConfig, provider, reasoningEffort } =
      resolveTurnModelContext(sessionService);
    // Factory Router resolves its concrete model in primeForMessage() below.
    const unprimedFactoryRouterModel = getUnprimedFactoryRouterModel();
    const isUnprimedFactoryRouterTurn =
      unprimedFactoryRouterModel !== undefined;
    const shouldPrewarmConnection =
      !isUnprimedFactoryRouterTurn &&
      (!getRuntimeAuthConfig().airgapEnabled ||
        !isRouterModel(sessionService.getDisplayActiveModel()));
    // Bootstrap can precede session activation. Open the connection before
    // catalog preparation only after admission. Airgap Auto must revalidate
    // cached picks in primeForMessage before opening any connection.
    if (shouldPrewarmConnection) prewarmModelConnection(modelSetting);
    // Before priming resolves the routed pick, report the router pseudo-model
    // rather than the placeholder default so first-turn telemetry/logs aren't
    // misattributed to the fallback model. The post-prime re-sync below
    // re-points telemetry at the concrete routed model.
    const prePrimeModelId = unprimedFactoryRouterModel ?? modelSetting;

    let errorMessage: string | null = null;
    // Bounded failure family of the error that ended the turn.
    let terminalErrorType: string | undefined;
    let failedCompaction:
      | {
          error: unknown;
          isCustom: boolean;
          modelId?: string;
          refusedModelId?: string;
          reason?: CompactionReason;
        }
      | undefined;

    // One-shot per runAgent so a 402 from the core model can't loop.
    let hasAttemptedDroidCoreSwap = false;
    // The refusal ladder's rungs are one-shot per refusal, not per runAgent:
    // both re-arm once a request succeeds. One runAgent can span a whole
    // autonomous task, and a ladder spent on an early refusal would make any
    // later one end the run with no resample at all.
    // First rung: one resample on the same model.
    let hasAttemptedRefusalResample = false;
    const outputDegenerationRetryState: OutputDegenerationRetryState = {
      attempted: false,
      resamples: 0,
    };
    // Second rung: one retry on another model, so a refusal that also
    // declines there can't loop. Tracks the override, origin model, original
    // refusal, and single-use credit token together so all reset sites clear
    // them atomically.
    let hasAttemptedRefusalRetry = false;
    const refusalRetry: {
      pending: {
        modelOverride: string;
        fromModel: string;
        fromCustomModel: boolean;
        originalError: unknown;
        creditToken: string | undefined;
      } | null;
    } = { pending: null };
    // Past both rungs: tell the agent once and continue on the session model.
    // Re-armed with the rungs; a refusal of the continuation ends the turn.
    let hasContinuedPastRefusal = false;
    // Never re-armed, so the run as a whole stays bounded.
    let refusalContinuationCount = 0;
    // Latched by any terminal-category refusal in the streak, so a later rung
    // that reports another category cannot reopen the continuation.
    let isTerminalRefusalStreak = false;

    let shouldContinueFromStopHook = false;
    let stopHookReasonToInject: string | null = null;
    let queuedEndOfLoopMessage:
      | (QueuedUserMessageRunParams & { hookContext: string | undefined })
      | undefined;
    let endOfTurnContinuationText: string | null = null;
    let endOfTurnContinuationError: Error | undefined;
    // Bound once the loop body defines it. Until then the turn takes nothing
    // from its queue: input it could not persist after a stop stays queued
    // for the host instead.
    let injectQueuedUserMessagesAtTurnEnd:
      | ((drained?: readonly QueuedUserMessageRunParams[]) => Promise<boolean>)
      | undefined;
    let missionWrapUpFailure: { error: unknown } | undefined;
    let endsWithoutFollowUp = false;
    // Set when the submitted message never reached the transcript. The
    // session context this turn consumed may stay in history, but the message
    // itself is nowhere, so no follow-up may answer on its behalf.
    let submittedMessageNotSaved = false;
    let todoCompletionReminderSent = false;
    // Latched once the suggestion lands, from either the turn-start check or
    // the mid-turn one, so a burst of tool calls cannot nudge repeatedly.
    let todoSuggestionSent = false;
    // The stale-plan reminder follows the same one-shot rule. Without this
    // latch, every tool batch after the threshold would append another copy.
    let todoStaleReminderSent = false;
    let consecutiveNoOutputTurns = 0;
    // Only a visible user message or a change of model or selected effort
    // restores the selected effort. A tool call does not: the no-output count
    // resets on one, and an effort that reset with it could climb back up
    // between stops. Nor does the end of a run: the record is kept per
    // session and loaded once this turn's session is known.
    let reasoningEffortStepDown: ReasoningEffortStepDown | undefined;
    // Per source, the tools the model has been shown so far this turn (null
    // while that source was unknown): the names the turn's catalog reminder
    // listed, then those plus what each inference request's tool array
    // exposed, then a rebuilt catalog a response boundary announced. A
    // settlement is only news when the rebuilt catalog offers a tool from
    // that source this set does not.
    let offeredToolNames: LateToolCatalogToolNames = {
      connector: null,
      mcp: null,
    };
    // Per source, the raw names it had published when the catalog was last
    // built. Change detection compares a source's raw listing with this,
    // never with the filtered `offeredToolNames`: selection (restrict lists,
    // connector-over-MCP dedupe) can keep raw names out of the catalog for
    // good, and comparing against the filtered set would rebuild at every
    // response boundary.
    let observedToolNames: LateToolCatalogToolNames = {
      connector: null,
      mcp: null,
    };
    // One loop-generated request per user turn for a settled catalog, any
    // source, so a catalog that keeps changing cannot keep the loop running
    // by itself. The queued wake turn is that request, and a stop-hook or
    // end-of-turn recursion of a turn that spent it inherits the spent
    // budget. Where the final message is the result there is no such request
    // at all: the settled catalog is announced for the next turn and nothing
    // more.
    let catalogFollowUpSpent =
      this.finalMessageIsTheResult(userMessageRun?.outputFormat) ||
      (userMessageRun?.continuation?.catalogContinuationSpent ?? false) ||
      wake !== undefined;
    // The request a settled catalog earned, from the moment it is earned
    // until its response lands: the sources that earned it and what the
    // model could call before it, so the response is read against the tools
    // that request added. A wake turn is that request from its start, past
    // the turn-start gates, so a wake those gates refused is never counted.
    let catalogFollowUp: {
      earnedBy: readonly LateToolCatalogSource[];
      offeredBefore: LateToolCatalogToolNames;
    } | null =
      wake !== undefined && armedWake !== null
        ? { earnedBy: [wake.source], offeredBefore: armedWake.offered }
        : null;
    // The resolutions still pending at the ordinary text-only stop, captured
    // there so a settlement during wrap-up cannot be lost. Degenerate stops
    // (no output, provider-closed turn, permission rejection) leave it empty
    // and never arm an idle wake.
    let pendingCatalogSettlements: readonly LateToolCatalogSettlement[] = [];
    let consecutiveIdenticalToolTurns = 0;
    let lastToolCallSignature: string | null = null;
    let lastToolResultSignature: string | null = null;
    let turnSessionId: string | undefined;
    // The provider reported the answer that ended the model loop as a normal
    // stop, whether the answer had visible text or the provider closed it
    // empty. Other finish reasons reach the same exits: a filtered or refused
    // answer with visible text, or a provider that reported none.
    let finishedOnModelStop = false;

    const settingsService = getSettingsService();
    const _settings = settingsService.getSettings();
    const agentRunStartTime = Date.now();
    const toolExecutionsBeforeRun =
      this.toolExecutor.getStartedExecutionCount();

    const wrapUpTurn = async (): Promise<void> => {
      const wrapUpSpan = startTurnWrapUp(turnSessionId);
      // Aborted by any stop that lands during wrap-up; a stop recorded earlier,
      // during a tool, leaves the controller alone.
      const wrapUpAbort = new AbortController();
      this.wrapUpAbortRef = wrapUpAbort;
      let wrapUpFailure:
        | { error: unknown; outcome: AgentPhaseOutcome }
        | undefined;
      try {
        if (wasCancelled) {
          progressOutcome = AgentPhaseOutcome.Cancelled;
        }
        this._endedCancelled = progressOutcome === AgentPhaseOutcome.Cancelled;
        this.turnExit.phaseOutcome = progressOutcome ?? undefined;

        Metrics.addToCounter(Metric.AGENT_PROGRESS_COUNT, 1, {
          outcome: progressOutcome || undefined,
          isSpecMode,
          modelId: modelSetting,
          modelProvider: provider,
          reasoningEffort,
          // The generic `count` label rather than a new one: labels share the
          // telemetry dataset's capped field budget.
          ...(reasoningEffortStepDown
            ? { count: reasoningEffortStepDown.levels }
            : {}),
          ...(outputDegenerationRetryState.resamples > 0
            ? { type: 'outputDegeneration' }
            : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(progressOutcome === AgentPhaseOutcome.Error && terminalErrorType
            ? { errorType: terminalErrorType }
            : {}),
        });

        if (
          progressOutcome === AgentPhaseOutcome.Error ||
          progressOutcome === AgentPhaseOutcome.Cancelled
        ) {
          ghosttyProgressMarkError();
        } else {
          ghosttyProgressClear();
        }

        // A prior turn hit a displayable credit-limit 402 and this turn
        // succeeded, so the limit has since been raised/reset. Clear the latch
        // and post a recovery note so the session no longer looks wedged. The
        // latch lives on SessionService because a fresh AgentLoop is created for
        // each turn, so the flag cannot be tracked on this instance.
        if (
          progressOutcome === AgentPhaseOutcome.Success &&
          sessionService.consumeDisplayableCreditLimit402Recovery()
        ) {
          this.persistSystem(
            getI18n().t('common:appMessages.creditLimitCleared'),
            MessageVisibility.UserOnly
          );
        }
        await this.publishScriptInterruptNotice(turnSessionId);

        // Completion sounds are owned by the TUI parent, which subscribes to
        // this turn's AGENT_TURN_COMPLETED notification (app.tsx). Playing here
        // too would double-fire whenever the agent loop runs in a process with
        // a registered sound callback.

        // Execute end-of-turn hooks. Cancelled turns emit an informational
        // idle_prompt Notification rather than Stop hooks, whose block/continue
        // control flow would override an explicit user cancellation. The
        // Notification is fired without awaiting so a slow hook cannot delay
        // the TUI's return to idle after Esc. turnStopRequested records a
        // stop in any phase up to here, a running tool included, which ends
        // the turn without wasCancelled. wasCancelled also covers an abort no
        // stop of this run recorded. Once the hooks run, a stop aborts them
        // through wrapUpAbort.
        const currentSessionId = sessionService.getCurrentSessionId();
        if (currentSessionId && (wasCancelled || this.turnStopRequested)) {
          await withTurnWrapUpStep({
            sessionId: turnSessionId,
            step: AgentWrapUpStep.NotificationStart,
            run: async () => {
              let notifyHookStarted: () => void = () => undefined;
              const hookStarted = new Promise<void>((resolve) => {
                notifyHookStarted = resolve;
              });
              void emitNotificationHook({
                message: stoppedIdlePromptText(this.turnStopCause),
                notificationType: 'idle_prompt',
                sessionId: currentSessionId,
                messageId,
                updateAction: this.params.updateAction,
                // The hook reports the turn's stop: no run is left waiting on
                // it for a later Stop to end.
                abortSignal: undefined,
                onStarted: notifyHookStarted,
              });
              await hookStarted;
            },
          });
        } else if (currentSessionId) {
          try {
            await withTurnWrapUpStep({
              sessionId: turnSessionId,
              step: AgentWrapUpStep.StopHooks,
              run: async () => {
                const currentMode = sessionService.getCurrentAutonomyMode();
                const outcome = await executeHooksWithDisplay(
                  HookEventName.Stop,
                  {
                    session_id: currentSessionId,
                    transcript_path:
                      sessionService.getSessionTranscriptPath() || '',
                    cwd: getAgentWorkingDirectory(),
                    permission_mode:
                      convertAutonomyModeToPermissionMode(currentMode),
                    hook_event_name: HookEventName.Stop,
                    message_id:
                      sessionService.getParentMessageId() ?? undefined,
                    stop_hook_active:
                      userMessageRun?.continuation?.stopHookActive ?? false,
                    tool_execution_count:
                      this.toolExecutor.getStartedExecutionCount() -
                      toolExecutionsBeforeRun,
                    elapsed_time: Date.now() - agentRunStartTime,
                  },
                  {
                    updateAction: this.params.updateAction,
                    sessionId: currentSessionId,
                    abortSignal: wrapUpAbort.signal,
                  }
                );

                if (outcome.kind === 'stop') {
                  endsWithoutFollowUp = true;
                } else if (outcome.kind === 'block') {
                  shouldContinueFromStopHook = true;
                  stopHookReasonToInject = outcome.reason;
                  logInfo('[Agent] Stop hook requested continuation');
                }

                // Ranked by what the results above did to the turn.
                this.turnExit.stopHookDecision = shouldContinueFromStopHook
                  ? StopHookDecision.Block
                  : outcome.kind === 'stop'
                    ? StopHookDecision.Stop
                    : StopHookDecision.None;
              },
            });
          } catch (error) {
            logException(error, '[Agent] Failed to execute end-of-turn hooks');
          }
        }
        if (wasCancelled) {
          await withTurnWrapUpStep({
            sessionId: turnSessionId,
            step: AgentWrapUpStep.InterruptNotice,
            run: () =>
              persistLlmOnlyReminder(
                this.params.updateAction,
                requestInterruptedText(this.turnStopCause),
                {
                  sessionId: turnSessionId,
                  harnessReminder: HarnessReminder.RequestInterrupted,
                }
              ),
          });
        }

        // A no-progress stop is final: Stop hooks still see it, but a block
        // would restart the loop with a fresh repeat budget.
        if (
          this.turnExit.ending === AgentTurnEnding.RepeatedIdenticalToolCalls
        ) {
          shouldContinueFromStopHook = false;
        }

        // wasCancelled covers only the model and tool loop; a stop can also
        // arrive while each wrap-up step below awaits, which is why every
        // later decision also reads turnStopRequested.
        if (
          !wasCancelled &&
          !this.turnStopRequested &&
          !endsWithoutFollowUp &&
          !submittedMessageNotSaved &&
          !shouldContinueFromStopHook &&
          injectQueuedUserMessagesAtTurnEnd &&
          this.params.drainEndOfLoopQueuedUserMessage
        ) {
          const queuedMessage = await withTurnWrapUpStep({
            sessionId: turnSessionId,
            step: AgentWrapUpStep.QueueDrain,
            run: () => this.params.drainEndOfLoopQueuedUserMessage!(),
          });
          if (
            queuedMessage &&
            (queuedMessage.text.trim() ||
              (queuedMessage.content?.length ?? 0) > 0 ||
              (queuedMessage.images?.length ?? 0) > 0 ||
              (queuedMessage.files?.length ?? 0) > 0)
          ) {
            const taken = {
              ...queuedMessage,
              messageId: queuedMessage.messageId ?? generateUUID(),
            };
            const admission = await this.admitTakenMessage(
              taken,
              taken.messageId
            );
            if (admission) {
              queuedEndOfLoopMessage = {
                ...taken,
                hookContext: admission.hookContext,
              };
            }
          }
        }

        if (
          progressOutcome === AgentPhaseOutcome.Success &&
          !wasCancelled &&
          !this.turnStopRequested &&
          !endsWithoutFollowUp &&
          !shouldContinueFromStopHook &&
          !queuedEndOfLoopMessage &&
          this.params.getEndOfTurnContinuationMessage
        ) {
          try {
            while (!this.turnStopRequested) {
              const continuation = await withTurnWrapUpStep({
                sessionId: turnSessionId,
                step: AgentWrapUpStep.Continuation,
                run: () => this.params.getEndOfTurnContinuationMessage!(),
              });
              if (continuation === null || typeof continuation === 'string') {
                if (continuation?.trim()) {
                  endOfTurnContinuationText = continuation;
                }
                break;
              }
              if (
                continuation.action !==
                EndOfTurnContinuationAction.ContinueWithQueuedMessages
              ) {
                assertNever(continuation.action);
              }
              // A stop that landed while the continuation waited leaves the
              // queue untaken, as any cancel does.
              if (this.turnStopRequested) break;
              // The continuation waited for work that arrives through the
              // queue. If nothing was left to fold in (a response boundary
              // already took it), ask again: the continuation only names
              // each queued arrival once, so this ends.
              if (await injectQueuedUserMessagesAtTurnEnd?.()) {
                endOfTurnContinuationText = wrapInSystemReminder(
                  QUEUED_MESSAGES_AT_TURN_END_CONTINUATION
                );
                break;
              }
            }
          } catch (error) {
            // A queued message the drain could not save ends the turn the
            // way every failed save does, below.
            if (error instanceof SubmittedMessageNotSavedError) throw error;
            // The continuation decides whether the turn may end; a failure
            // here (missing structured output, Script runs lost at the cap)
            // is the turn's terminal error, not a reason to go idle as if
            // the turn had succeeded.
            wrapUpFailure = { error, outcome: AgentPhaseOutcome.Error };
            endOfTurnContinuationError =
              error instanceof Error
                ? error
                : new MetaError('End-of-turn continuation failed', {
                    cause: error,
                  });
          }
        }

        if (
          progressOutcome === AgentPhaseOutcome.Success &&
          !wasCancelled &&
          !this.turnStopRequested &&
          !endsWithoutFollowUp &&
          !submittedMessageNotSaved &&
          !shouldContinueFromStopHook &&
          !queuedEndOfLoopMessage &&
          !endOfTurnContinuationText &&
          !endOfTurnContinuationError
        ) {
          // The whole logical history, not the post-summary suffix: a
          // compaction can anchor its summary on this turn's own reply.
          if (
            owesMessageUserReminder(
              sessionService.getCurrentSessionTags(),
              () => this.params.getConversationHistory()
            )
          ) {
            endOfTurnContinuationText = MESSAGE_USER_REMINDER;
          }
        }

        // A turn that must end here starts nothing on its own, whatever a
        // Stop hook's block asked for: a refused turn would only be refused
        // again, for as long as the hook keeps blocking.
        if (endsWithoutFollowUp) shouldContinueFromStopHook = false;

        // A turn whose message was never saved goes idle below: a
        // continuation would answer the hook's reason alone, with the user's
        // prompt nowhere in history.
        if (submittedMessageNotSaved) {
          shouldContinueFromStopHook = false;
          endOfTurnContinuationText = null;
        }

        // Stop wins over anything this turn would start on its own: the
        // automatic continuations are dropped, and end-of-loop input the turn
        // already took from its queue is persisted for the next explicit turn
        // instead of answered now (input the continuation's drain took is
        // already persisted). With an unstopped pending handoff nothing
        // awaits between here and wrap-up's return; the caller's await of
        // this wrap-up is the one yield left before dispatch. A stop that
        // lands there counts against the dispatched run, which starts from
        // this run's baseline (continueTurn) and ends cancelled before its
        // first request, as when the stop lands during that request: its
        // prompt is saved and nothing is sent. The stopped and no-handoff
        // paths still await preservation, the Idle step, possibly mission
        // completion, and the stopped turn's Script notice below.
        if (this.turnStopRequested) {
          shouldContinueFromStopHook = false;
          endOfTurnContinuationText = null;
          if (queuedEndOfLoopMessage) {
            // Taken before the drain: a message whose save fails is reported
            // unsent and must not be dispatched as the next turn. The drain
            // admits it again, and a stopped turn's admission runs no hook.
            const taken = queuedEndOfLoopMessage;
            queuedEndOfLoopMessage = undefined;
            await injectQueuedUserMessagesAtTurnEnd?.([taken]);
          }
        }

        if (
          !shouldContinueFromStopHook &&
          !queuedEndOfLoopMessage &&
          !endOfTurnContinuationText &&
          !endOfTurnContinuationError
        ) {
          // Hand the resolutions the turn stopped waiting for to the idle
          // session: when one settles with tools the turn could not call, one
          // continuation of that turn is queued through the ordinary runner.
          // The arm lives with the wake module, not this instance, because
          // exec and daemon hosts dispose the loop after every turn.
          if (
            pendingCatalogSettlements.length > 0 &&
            !wasCancelled &&
            !this.turnStopRequested &&
            !endsWithoutFollowUp &&
            !catalogFollowUpSpent &&
            turnSessionId !== undefined &&
            logicalTurnId !== undefined
          ) {
            const idleWake = {
              requestAttribution: getClientRequestAttribution(),
              sessionId: turnSessionId,
              turnId: logicalTurnId,
              ...(providerRoutingTurnId !== logicalTurnId
                ? { providerRoutingTurnId }
                : {}),
              usageTurnAttribution,
              offered: offeredToolNames,
            };
            if (armLateToolCatalogWake(idleWake)) {
              void wakeForSettledToolCatalog(
                idleWake,
                pendingCatalogSettlements
              );
            }
          }
          await withTurnWrapUpStep({
            sessionId: turnSessionId,
            step: AgentWrapUpStep.Idle,
            run: () => {
              // Track assistant active time for this run
              const elapsed = Date.now() - agentRunStartTime;
              const prevActiveTime = sessionService.getAssistantActiveTime();
              sessionService.setAssistantActiveTime(prevActiveTime + elapsed);

              this.setAgentIdle();
              telemetryClient.setModelId(null);
              this.setState((prev) => ({
                ...prev,
                status: {
                  ...prev.status,
                  state: AgentStatusState.Idle,
                },
              }));

              this.maybeTriggerTodoCompletionAtTurnEnd(
                progressOutcome,
                todoCompletionReminderSent
              );
            },
          });

          // The runner leaves a finished mission in OrchestratorTurn so the
          // orchestrator can act on the final handoff (AC-904); once the
          // orchestrator goes idle with every feature complete, the mission is
          // done and must be stamped Completed here or it stays active forever.
          if (
            progressOutcome === AgentPhaseOutcome.Success &&
            isMissionOrchestratorSession(
              sessionService.getCurrentSessionTags()
            ) &&
            !isSideChatSession()
          ) {
            try {
              await withTurnWrapUpStep({
                sessionId: turnSessionId,
                step: AgentWrapUpStep.MissionCompletion,
                run: completeMissionAtOrchestratorTurnEnd,
              });
            } catch (error) {
              wrapUpFailure = { error, outcome: AgentPhaseOutcome.Error };
              missionWrapUpFailure = { error };
            }
          }

          // Read after every wrap-up step of a turn that starts nothing
          // more, so a stop that landed during any of them still wins.
          if (
            finishedOnModelStop &&
            progressOutcome === AgentPhaseOutcome.Success &&
            this.turnExit.stopHookDecision === StopHookDecision.None &&
            !wasCancelled &&
            !this.turnStopRequested &&
            !endsWithoutFollowUp &&
            !submittedMessageNotSaved &&
            !wrapUpFailure
          ) {
            this.turnExit.naturalStop = true;
          }
        }
      } catch (error) {
        wrapUpFailure = {
          error,
          outcome: isAbortError(error)
            ? AgentPhaseOutcome.Cancelled
            : AgentPhaseOutcome.Error,
        };
        // The wrap-up drains save queued messages after the turn body's
        // catch has run; a save they fail ends the turn through the same
        // handler, and the host learns of it from the turn's state alone.
        if (error instanceof SubmittedMessageNotSavedError) {
          this.endTurnOnUnsavedSubmission(error, turnSessionId);
        } else {
          throw error;
        }
      } finally {
        this.wrapUpAbortRef = null;
        // A stop that landed during wrap-up interrupted Scripts after the
        // turn-end publication above, so every exit of wrap-up publishes
        // their notice again.
        if (this.turnStopRequested) {
          await this.publishScriptInterruptNotice(turnSessionId);
        }
        // A failed wrap-up skips the Idle step, but its run still ends.
        if (wrapUpFailure && this.runningRef) this.setAgentIdle();
        wrapUpSpan.end(
          wrapUpFailure ?? { outcome: progressOutcome ?? undefined }
        );
      }
    };

    // Set while this turn holds context the session is owed and no stored row
    // carries: the refresh it took from the session, or a prompt's context
    // message. Whatever is left when the turn ends, however it ends, is
    // collected again by the next one.
    let systemInfoRefreshOwed = false;

    try {
      if (userMessageRun) {
        const configuredToolFormat =
          getExecRuntimeConfig().getStructuredOutputFormat();
        if (userMessageRun.outputFormat && configuredToolFormat) {
          throw new StructuredOutputError({
            code: StructuredOutputErrorCode.InvalidSchema,
            message:
              'A turn cannot require both final-message and StructuredOutput tool delivery.',
          });
        }
        if (userMessageRun.outputFormat) {
          finalStructuredOutputObligation = new StructuredOutputObligation({
            turnId: messageId!,
            outputFormat: userMessageRun.outputFormat,
          });
        }
        this.structuredOutputObligation =
          userMessageRun.structuredOutputObligation ??
          (this.structuredOutputObligation?.turnId === messageId
            ? this.structuredOutputObligation
            : configuredToolFormat
              ? new StructuredOutputObligation({
                  turnId: messageId!,
                  outputFormat: configuredToolFormat,
                })
              : undefined);
      }

      // A pending tool_use here belongs to a turn that will never finish it.
      // The refusals above hand the prompt back before this point; a save
      // that fails below still leaves that turn abandoned. A resume turn
      // skips this: resumeLoop settled what it does not replay and runs the
      // rest.
      if (mode.kind === AgentTurnKind.User) {
        this.settlePendingToolCalls(
          this.params.getPendingToolIds(),
          TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
          generateUUID()
        );
      }

      const sessionId = sessionService.getCurrentSessionId();
      if (!sessionId) {
        throw new MetaError(
          getI18n().t('common:execRunner.noActiveSessionController')
        );
      }
      turnSessionId = sessionId;
      // Every loop-generated turn (a continuation, a catalog wake, a queued
      // completion, a resume) inherits the session's lowered effort, and so
      // does a turn opened by text nobody typed; only a user request lifts it.
      if (
        userMessageRun !== null &&
        userMessageRun.continuation === undefined &&
        wake === undefined &&
        isUserRequest({
          role,
          visibility,
          userMessageSource: userMessageRun.userMessageSource,
          literalText,
        })
      ) {
        thresholdCompaction.startUserTurn(messageId);
        reasoningEffortStepDowns.delete(sessionId);
        sessionService.applyNewSessionPromptSettings();
      }
      reasoningEffortStepDown = reasoningEffortStepDowns.get(sessionId);
      const setReasoningEffortStepDown = (
        next: ReasoningEffortStepDown | undefined
      ) => {
        reasoningEffortStepDown = next;
        if (next) reasoningEffortStepDowns.set(sessionId, next);
        else reasoningEffortStepDowns.delete(sessionId);
      };
      sessionService.beginProviderRoutingTurn(providerRoutingTurnId);
      this.mcpAuthReminderSessionId = sessionId;

      // Opens the turn span before the first LLM call or tool run, and no-ops
      // when a continuation re-enters this method inside the same turn.
      ensureTurnStarted(sessionId, {
        turnId: logicalTurnId,
        kind: mode.kind,
        getCallingSessionId: () =>
          sessionService.getCallingSessionId(sessionId),
      });

      telemetryClient.setModelId(prePrimeModelId);

      if (isFirstMessage) {
        // `reason` and `count` distinguish an empty first turn from a valid
        // first turn whose history contains only hidden notices.
        logInfo('[Agent] Agent session started', {
          sessionId,
          modelId: prePrimeModelId,
          isByok: prePrimeModelId.startsWith('custom:') ? 'true' : 'false',
          isSpecMode,
          reason: this.params.isConversationEmpty()
            ? 'empty_conversation'
            : 'no_visible_user_message',
          count: this.params.getRawConversationHistory().length,
        });
      }

      // Defer the lock until the router picks a concrete model; locking the
      // placeholder default would later read as a provider switch.
      if (!isUnprimedFactoryRouterTurn) {
        ensureProviderLocks({
          sessionService,
          provider,
          isCustomModel: modelConfig.isCustom,
        });
      }

      // Refresh latest compaction summary. A session's first usage measurement
      // counts accrual from zero only when this read succeeds and finds no LLM
      // summary. A read that throws leaves the answer unknown and does not end
      // the turn. A record the reader rejects as invalid is skipped, so the
      // summary this turn sends and this answer both come from the valid
      // records that remain. Decided here and set again by this turn's commit,
      // never read from the refs at the boundary: a provider switch or
      // signature recovery overwrites them with its serialization, which is no
      // compression.
      let transcriptMayHoldLlmSummary = true;
      try {
        const summaries = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.Summary,
          run: () => loadLastSummaryMetas(sessionService, sessionId),
        });
        this.setSummaryRefs({ sessionId, ...summaries });
        transcriptMayHoldLlmSummary =
          summaries.latestLlm?.summaryKind === CompactionSummaryKind.LlmSummary;
      } catch {
        // ignore
      }

      const batchActions: StateAction[] = [];

      // Block order inside this context message is NOT a contract (match by
      // content, not position), except two e2e-pinned rules
      // (system-reminders-file-change.test.ts): the environment snapshot
      // precedes file-change reminders, and the user's text is never merged
      // in (it ships as its own message below).
      //
      // On the first turn the stable blocks anchor the pinned prompt-cache
      // prefix shared across sessions, so nothing whose bytes change on
      // their own clock (current date, ls/git snapshot) may be pushed to
      // stableContextBlocks — volatile bytes inside
      // the prefix would fork it per day, commit, or working-tree edit. Those
      // reminders go in volatileContextBlocks;
      // assembleContextMessageContent appends them after the
      // CACHE_PIN_BLOCK_ID boundary.
      const stableContextBlocks: ContentBlock[] = [];
      let announcesStateChange = false;
      const userMessageContent: ContentBlock[] = [];
      let openFileReminder: ReturnType<typeof buildLlmOnlyReminder> | null =
        null;
      const volatileContextBlocks: ContentBlock[] = [];

      const llmHistoryForReminders = this.params.getConversationHistory();
      // Post-summary slice of the transcript: reminder state-diffing (catalog
      // deltas, MCP auth) compares against it, re-announcing summarized state.
      const retainedHistoryForReminders = llmHistoryForReminders.slice(
        resolveSummarySuffixStart(llmHistoryForReminders, this.lastSummaryRef)
      );
      /** The row this turn's request puts in front of the model under `id`. */
      const rowInView = (id: string): FactoryDroidMessage | undefined =>
        retainedHistoryForReminders.find((row) => row.id === id);
      // Only a prompt the model has not seen is submitted (rows inserted,
      // one-shot inputs consumed); one the transcript holds is answered on the
      // history holding it, so no one-shot input is consumed for it.
      const isPromptTurn =
        messageId !== undefined &&
        rowInView(messageId) === undefined &&
        !sessionService.hasPersistedMessage(messageId);
      const isSessionResume = isPromptTurn
        ? sessionService.checkAndClearWasSessionResumed()
        : false;
      const summaryEmbedsEnvironment = Boolean(this.lastSummaryRef?.systemInfo);
      // A fork or resume into another directory changes no in-process cwd,
      // so no flag records it; the newest snapshot the model can see does.
      // The first turn snapshots anyway and must not also read as drift.
      const needsSystemInfoRefresh =
        (isPromptTurn || mode.kind === AgentTurnKind.Resume) &&
        (sessionService.checkAndClearSystemInfoRefreshNeeded() ||
          (isPromptTurn &&
            !(isFirstMessage && !summaryEmbedsEnvironment) &&
            !snapshotNamesWorkingDirectory(
              retainedHistoryForReminders,
              this.lastSummaryRef?.systemInfo,
              getAgentWorkingDirectory()
            )));
      systemInfoRefreshOwed = needsSystemInfoRefresh;
      // A refresh re-reads every instruction file, the personal ones included.
      if (needsSystemInfoRefresh && sessionId) {
        forgetSessionPersonalInstructions(sessionId);
      }
      const canonicalHistory = this.params.getRawConversationHistory();
      const currentSessionTags = sessionService.getCurrentSessionTags();
      // The turn sends main's captured tools, so announcements built from this
      // session's own catalog would describe tools the request does not carry.
      // A side chat may read main's mission but never change its state.
      const isSideChat = isSideChatSession();
      const replaysPinnedPrefix =
        isSideChat &&
        sessionService.getRequestPrefixPin(
          modelSetting,
          getEffectiveToolExecutionMode()
        ) !== undefined;
      const isSubagent = this.isSubagentSession();
      const isTodoNudgeExempt = isExemptFromTodoNudges(currentSessionTags);
      const todoWriteEnabled = isTodoWriteEnabledForSession(currentSessionTags);
      // The catalog list this turn holds, with the mode it lists tools for.
      let turnCatalog: PreparedDeferredTools | null = null;
      let currentSkillsReminder = '';
      let preparedTurnDynamicDiscoveryReminder: Awaited<
        ReturnType<typeof prepareDynamicDiscoveryReminder>
      > = null;
      const resolveCurrentSpecModeReminder = (): string => {
        const { modelId: activeModelId, customModel } =
          resolveActiveSessionModel();
        const usesCreateEditTools =
          resolveFileEditToolProfile({
            modelId: activeModelId,
            customModel: customModel ?? undefined,
          }) === FileEditToolProfile.CreateEdit;
        return wrapInSystemReminder(
          buildSpecModeReminder({
            isAskUserEnabled: true,
            usesCreateEditTools,
          })
        );
      };

      const persistCurrentSpecModeReminder = async (): Promise<void> => {
        while (true) {
          const specModeActive =
            sessionService.isSpecMode() && !sessionService.isMissionMode();
          const entered = sessionService.hasPendingSpecModeReminder();
          const exited = sessionService.hasPendingSpecModeExitReminder();
          const history = this.params.getConversationHistory();
          // The model follows its latest mode instruction, so only the latest
          // retained one counts as announced. A run that applied a mode
          // without saving it (exec over a saved session) leaves the saved
          // mode contradicted by the transcript with no pending transition.
          const {
            text: latestInstruction,
            outranked: latestOutranked,
            harnessAuthoredRetained,
          } = latestSpecModeInstruction(
            history.slice(
              resolveSummarySuffixStart(history, this.lastSummaryRef)
            )
          );
          const reminder = specModeActive
            ? resolveCurrentSpecModeReminder()
            : exited ||
                (latestInstruction !== null &&
                  (latestInstruction !== SPEC_MODE_EXIT_INSTRUCTION ||
                    latestOutranked))
              ? SPEC_MODE_EXIT_INSTRUCTION
              : '';
          if (
            !reminder ||
            (!entered &&
              !exited &&
              latestInstruction === reminder &&
              !latestOutranked)
          ) {
            return;
          }

          const persisted = await persistLlmOnlyReminder(
            this.params.updateAction,
            reminder,
            {
              compactionSummaryId: this.lastSummaryRef?.id,
              messageId: specModeInstructionMessageId({
                harnessAuthoredRetained,
              }),
            }
          );
          if (!persisted) return;

          // The mode moved while the write was in flight: the next pass
          // reads the instruction just written as the latest and corrects it.
          const latestSpecModeActive =
            sessionService.isSpecMode() && !sessionService.isMissionMode();
          if (latestSpecModeActive !== specModeActive) continue;

          if (entered) sessionService.checkAndClearPendingSpecModeReminder();
          if (exited) sessionService.checkAndClearPendingSpecModeExitReminder();
          return;
        }
      };

      const persistBtwForkReminder = async (): Promise<boolean> => {
        const sessionTags = sessionService.getCurrentSessionTags();
        const reminder = isSideChatSession(sessionTags)
          ? formatBtwForkReminder(
              sessionTags,
              sessionService.getBtwInFlightTail()
            )
          : '';
        if (
          !reminder ||
          historyContainsReminderAfterSummary(
            this.params.getConversationHistory(),
            reminder,
            this.lastSummaryRef
          )
        ) {
          return false;
        }
        return await persistLlmOnlyReminder(
          this.params.updateAction,
          reminder,
          {
            compactionSummaryId: this.lastSummaryRef?.id,
          }
        );
      };

      const persistWorkstreamTasksReminder = async (): Promise<boolean> => {
        const reminder = getWorkstreamTasksReminder(
          sessionService.getCurrentSessionTags(),
          {
            workstreamTasks: () => sessionService.getWorkstreamTasks(),
            spawnTaskRequired: () =>
              getSpawnAgentTaskIdMode(
                sessionId,
                sessionService.getCurrentSessionTags()
              ) === SpawnAgentTaskIdMode.Required,
          }
        );
        if (
          !reminder ||
          historyContainsReminderAfterSummary(
            this.params.getConversationHistory(),
            reminder,
            this.lastSummaryRef
          )
        ) {
          return false;
        }
        return await persistLlmOnlyReminder(
          this.params.updateAction,
          reminder,
          {
            compactionSummaryId: this.lastSummaryRef?.id,
          }
        );
      };

      const persistWorkstreamDocsReminder = async (): Promise<boolean> => {
        const tags = sessionService.getCurrentSessionTags();

        const reminder = getWorkstreamDocsReminder(tags, {
          sharedContext: isMissionsV2SharedContextEnabled,
          docCollab: isWorkstreamDocCollabM2Enabled,
          workstreamTasks: () => sessionService.getWorkstreamTasks(),
          sharedFolderUnavailable: () => {
            // Without shared folders (missions_v2_tui alone) describeSharedFolder
            // reports none rather than Off. Airgap's are local directories.
            if (!getSpaceSyncService().foldersEnabled()) return true;
            return !isReadableSharedFolder(
              getSpaceSyncService().describeSharedFolder(sessionId, tags)
            );
          },
        });

        if (
          !reminder ||
          historyContainsReminderAfterSummary(
            this.params.getConversationHistory(),
            reminder,
            this.lastSummaryRef
          )
        ) {
          return false;
        }

        return await persistLlmOnlyReminder(
          this.params.updateAction,
          reminder,
          {
            compactionSummaryId: this.lastSummaryRef?.id,
          }
        );
      };

      // Whether a Ledger reminder followed a message this turn. A compaction in
      // the turn can summarize it away while the turn still owes the progress
      // update, so the next request files it once more.
      let ledgerRemindedThisTurn = false;
      const renewLedgerReminderAfterCompaction = async (): Promise<boolean> => {
        if (!ledgerRemindedThisTurn) return false;
        const history = this.params.getConversationHistory();
        return (
          !history
            .slice(resolveSummarySuffixStart(history, this.lastSummaryRef))
            .some(isLedgerMessageReminder) &&
          (await persistLlmOnlyReminder(
            this.params.updateAction,
            LEDGER_MESSAGE_REMINDER,
            {
              compactionSummaryId: this.lastSummaryRef?.id,
              harnessReminder: HarnessReminder.LedgerProgress,
            }
          ))
        );
      };

      try {
        // Builds the reminder from one catalog build; persisted once into
        // history, append-only and byte-stable as tools load. Mid-session
        // catalog changes are announced as append-only deltas, never baseline
        // rewrites. The planner also runs when the catalog is empty on a
        // unified-gateway turn: with a retained baseline that means every
        // tool disappeared, which must be announced as a removal update.
        // Read before the build so a tool that lands during it still differs
        // from this snapshot at the first response boundary.
        observedToolNames = lateToolCatalogToolNamesNow();
        const preparedDeferredTools = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.ToolCatalog,
          run: () => prepareDeferredToolsForTurn(sessionId, catalogTurnId),
        });
        turnCatalog = preparedDeferredTools;
        offeredToolNames = preparedDeferredTools.offeredToolNames;
        const announcement = this.planCatalogAnnouncement(
          retainedHistoryForReminders,
          preparedDeferredTools
        );
        if (announcement !== null && !replaysPinnedPrefix) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: announcement,
          });
          announcesStateChange = true;
        }
      } catch (error) {
        logWarn('[Agent] Failed to build deferred tools reminder', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }

      try {
        // Turn-start delivery of the append-only, per-server-set-diffed auth
        // state (see planMcpAuthReminder); mid-session changes are covered by
        // the push-based watcher (ensureMcpAuthReminderWatcher).
        const authAnnouncement = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.McpAuth,
          run: () =>
            planMcpAuthReminder(
              buildMcpAuthRequiredServerNames,
              () => retainedHistoryForReminders
            ),
        });
        if (authAnnouncement) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: authAnnouncement,
          });
          announcesStateChange = true;
        }
      } catch (error) {
        logWarn('[Agent] Failed to build MCP auth reminder', {
          errorMessage:
            error instanceof Error ? error.message : 'Unknown error',
        });
      }

      // A resumed turn settles readiness behind its tool results.
      if (mode.kind === AgentTurnKind.User) {
        await this.settleMcpReadiness(mode.mcpStatusWarning, sessionId);
      }

      const currentDate = new Date();
      const currentDateReminder = formatCurrentDateReminder(currentDate);
      if (
        !isSubagent &&
        !historyContainsCurrentDateReminderAfterSummary(
          llmHistoryForReminders,
          this.lastSummaryRef,
          currentDate
        )
      ) {
        volatileContextBlocks.push({
          type: MessageContentBlockType.Text,
          text: currentDateReminder,
        });
      }

      // A reaction never starts a turn: the next prompt's context row tells
      // Droid what people changed since the last note. The note names the last
      // reaction change it covers, so what it told is saved with it.
      if (isPromptTurn && !isSideChat && !isSubagent) {
        try {
          const note = planMessageReactionNote({
            events: await sessionService.getMessageReactionEvents(),
            history: canonicalHistory,
            summary: this.lastSummaryRef,
          });
          if (note) {
            volatileContextBlocks.push({
              type: MessageContentBlockType.Text,
              text: note,
            });
            announcesStateChange = true;
          }
        } catch (error) {
          logException(error, '[Agent] Failed to note message reactions');
        }
      }

      // Writes the members note owed to the next request, read from the
      // transcript it sends, so it names members who joined mid-turn and
      // returns after a compaction summarized it away; true when the history
      // grew. A reply mentions whom its request's note names
      // (`readAnnouncedMentionRoster`), so a note that could not be written
      // leaves the one before it in force. People read a MessageUser
      // orchestrator only through its posts, never its reply text, so a
      // mention it commits there would notify someone who sees no chip.
      const mentionsMembers =
        !isSideChat &&
        !isSubagent &&
        !isMissionV2ToolMessagingOn(
          getMissionV2SessionTagMetadata(currentSessionTags)
        );
      const readRosterFrom = createAgentMentionRosterReader();
      const persistSessionMembersNote = async (): Promise<boolean> => {
        const roster = mentionsMembers
          ? await readRosterFrom(this.params.getRawConversationHistory())
          : undefined;
        if (!roster) return false;
        const history = this.params.getConversationHistory();
        const note = planSessionMembersNote({
          roster,
          history: history.slice(
            resolveSummarySuffixStart(history, this.lastSummaryRef)
          ),
        });
        return (
          note !== null &&
          persistLlmOnlyReminder(this.params.updateAction, note, {
            compactionSummaryId: this.lastSummaryRef?.id,
          })
        );
      };

      // `null` is a failed read, which the planner keeps apart from a read
      // that found no skills.
      const readSkills = async (
        read: () => Promise<Skill[]>
      ): Promise<Skill[] | null> => {
        try {
          return await read();
        } catch (error) {
          logWarn('[Agent] Failed to read skills', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
          return null;
        }
      };
      let availableSkillsForReminder: Skill[] | null = null;
      let skillsReadBehindSummaryId: string | undefined;
      const skillsWorkingTokenLimit =
        getSettingsService().getCompactionTokenLimitForModel(modelSetting);
      const readSkillsForReminder = async (
        traced: (read: () => Promise<Skill[]>) => Promise<Skill[]> = (read) =>
          read()
      ): Promise<void> => {
        skillsReadBehindSummaryId = this.lastSummaryRef?.id;
        availableSkillsForReminder = await readSkills(() =>
          traced(() => getAdvertisableSkills({ sessionId }))
        );
        currentSkillsReminder =
          availableSkillsForReminder === null
            ? ''
            : formatAvailableSkillsReminder(availableSkillsForReminder, {
                workingTokenLimit: skillsWorkingTokenLimit,
                priority: skillReminderPriority,
              });
      };
      await readSkillsForReminder((read) =>
        withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.Skills,
          run: read,
        })
      );

      // The only producer of skills announcements, the first message
      // included: with nothing shown it sends the full listing, and later
      // growth or an edited trigger (a plugin installed, a skill file added or
      // changed, a resume or directory change) goes out as an append-only
      // delta, never a rewritten baseline, so the cached prefix stays
      // byte-stable. The shown entries are recomputed from the reminders
      // `history` shows, so they cannot outlive the history they describe (a
      // reload, a failed append, a context row discarded or never inserted).
      // Behind a summary they start from the listing saved with it, which
      // request assembly puts in the slot, a handoff child's first prompt
      // included. After a summary that saved none, the retained transcript
      // alone says what was shown, so a missing listing is persisted rather
      // than prepended ahead of the cached history. A side chat replaying
      // main's prefix keeps main's listing.
      //
      // The current skills are read behind the summary the shown entries
      // start from. A summary adopted mid-turn saved the listing it read
      // itself, which can be newer than the turn's read; planned against the
      // older read, its entries would look stale and a delta would restore
      // the outdated descriptions.
      const planOwedSkillsAnnouncement = async (
        history: FactoryDroidMessage[],
        replaysPin: boolean
      ): Promise<string | null> => {
        if (skillsReadBehindSummaryId !== this.lastSummaryRef?.id) {
          await readSkillsForReminder();
        }
        if (replaysPin) return null;
        const announcement = await planSkillsAnnouncement({
          shownSkillEntries: deriveShownSkillEntries(
            projectRetainedSkillsReminders(history, this.lastSummaryRef)
          ),
          currentSkills: availableSkillsForReminder,
          currentReminder: currentSkillsReminder,
          // The Skill tool's own read, so a withdrawn name is one it no
          // longer activates.
          readSkillToolSkills: () => readSkills(() => getAllSkills()),
          workingTokenLimit: skillsWorkingTokenLimit,
          priority: skillReminderPriority,
        });
        return announcement.kind === 'none' ? null : announcement.text;
      };
      // A prompt turn's context row carries the announcement ahead of the
      // prompt, the first listing inside the pinned prefix; what a request
      // still lacks is persisted at its boundary.
      const turnSkillsAnnouncement = await planOwedSkillsAnnouncement(
        llmHistoryForReminders,
        replaysPinnedPrefix
      );
      if (turnSkillsAnnouncement !== null) {
        stableContextBlocks.push({
          type: MessageContentBlockType.Text,
          text: turnSkillsAnnouncement,
        });
        announcesStateChange = true;
      }

      if (isPromptTurn) {
        try {
          preparedTurnDynamicDiscoveryReminder =
            await prepareDynamicDiscoveryReminder(
              this.visibleHistoryTextMatches
            );
          if (preparedTurnDynamicDiscoveryReminder) {
            stableContextBlocks.push({
              type: MessageContentBlockType.Text,
              text: preparedTurnDynamicDiscoveryReminder.text,
            });
          }
        } catch (error) {
          logWarn('[Agent] Failed to build dynamic discovery reminder', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      // Built once per turn when the session's role allows Task, so it can be
      // both announced at turn start and re-attached after compaction drops it:
      // the Task tool relies on this reminder for the set of valid
      // subagent_type names.
      let subagentsReminderForReattach = '';
      if (!isSubagent) {
        try {
          if (sessionToolPredicate()(taskCliTool)) {
            subagentsReminderForReattach =
              (await withTurnInitializationStep({
                sessionId,
                step: AgentInitializationStep.SubagentCatalog,
                run: () =>
                  buildAvailableSubagentsReminder({
                    workingTokenLimit:
                      getSettingsService().getCompactionTokenLimitForModel(
                        modelSetting
                      ),
                  }),
              })) ?? '';
          }
        } catch (error) {
          logWarn('[Agent] Failed to build subagents reminder', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      if (
        (isFirstMessage || isSessionResume || needsSystemInfoRefresh) &&
        subagentsReminderForReattach &&
        !llmHistoryForReminders.some((msg) =>
          messageContainsText(msg, subagentsReminderForReattach)
        )
      ) {
        stableContextBlocks.push({
          type: MessageContentBlockType.Text,
          text: subagentsReminderForReattach,
        });
      }

      // The environment block is snapshotted only when what it describes
      // changed: first message, /cwd change, provider switch, a resume or
      // fork whose newest snapshot names another directory. A new snapshot
      // follows the older ones, which stay in place. Same-directory resume
      // and same-provider model changes deliberately do NOT re-snapshot;
      // that would spend context on live-state lines the model can
      // rediscover, and compaction/provider
      // switch summaries embed a fresh block anyway — which also covers a
      // /compact handoff's first turn, so appending another here would put
      // two same-turn environment blocks in front of the model.
      const activeCustomModel = findCustomModel(
        modelSetting,
        getSettingsService().getCustomModels()
      );
      const unmappedNotice =
        activeCustomModel && getByokUnmappedModelNotice(activeCustomModel);
      // Hosts build a fresh AgentLoop per turn and compaction can drop the
      // notice from hydrated history, so session settings record it.
      if (
        activeCustomModel &&
        unmappedNotice &&
        !sessionService.hasShownByokUnmappedNotice(activeCustomModel.id)
      ) {
        this.persistSystem(unmappedNotice, MessageVisibility.UserOnly);
        sessionService.markByokUnmappedNoticeShown(activeCustomModel.id);
      }

      // A first turn can find an environment block already in view: a side
      // chat forked during main's first request carries main's, and a rewind
      // or retry before the first prompt keeps the prompt's context row. A
      // second copy would only repeat it; a side chat keeps main's even when
      // it names another directory, so its prefix stays the one it shares
      // with main's request.
      const environmentInHistory =
        lastReminderTextMatching(
          retainedHistoryForReminders,
          isStandaloneSystemInfoReminder
        ) !== null;
      const inheritsEnvironment =
        environmentInHistory &&
        (isSideChatSession() ||
          snapshotNamesWorkingDirectory(
            retainedHistoryForReminders,
            this.lastSummaryRef?.systemInfo,
            getAgentWorkingDirectory()
          ));
      let systemInfoRefreshCollected = false;
      if (
        (isFirstMessage && !summaryEmbedsEnvironment && !inheritsEnvironment) ||
        needsSystemInfoRefresh
      ) {
        try {
          const customModels = getSettingsService().getCustomModels();
          const customModel = findCustomModel(modelSetting, customModels);
          const modelName = this.resolveModelDisplayName(
            sessionService.getDisplayActiveModel()
          );

          if (isFirstMessage && customModel) {
            const providerWarning = validateByokProviderConfig(customModel);
            if (providerWarning) {
              this.persistSystem(
                getI18n().t('errors:agent.errorPrefix', {
                  message: providerWarning,
                })
              );
            }
          }

          // Use a full refresh after cwd changes so the next turn sees the new
          // repo state, guidelines, droids, and tool context immediately.
          logInfo('[Agent] Collecting system info', {
            cwd: getAgentWorkingDirectory(),
            isInitial: isFirstMessage,
            refreshCache: needsSystemInfoRefresh,
          });
          const systemInfo = await withTurnInitializationStep({
            sessionId,
            step: AgentInitializationStep.SystemInfo,
            run: () =>
              needsSystemInfoRefresh ? getSystemInfo() : prefetchSystemInfo(),
          });
          logInfo('[Agent] System info collected', {
            hasState: (systemInfo.guidelinesInfo ?? []).length > 0,
            count: (systemInfo.guidelinesInfo ?? []).length,
          });
          announcesStateChange ||= needsSystemInfoRefresh;
          if (environmentInHistory || summaryEmbedsEnvironment) {
            stableContextBlocks.push({
              type: MessageContentBlockType.Text,
              text: ENVIRONMENT_REFRESH_NOTICE,
            });
          }
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: formatSystemReminder(systemInfo, {
              modelName,
              sessionTags: sessionService.getCurrentSessionTags(),
              sessionOrigin: sessionService.getCurrentSessionOrigin(),
              includeVolatileState: false,
            }),
          });
          systemInfoRefreshCollected = needsSystemInfoRefresh;
          const workspaceStateReminder =
            formatWorkspaceStateReminder(systemInfo);
          if (workspaceStateReminder) {
            volatileContextBlocks.push({
              type: MessageContentBlockType.Text,
              text: workspaceStateReminder,
            });
          }
        } catch (systemReminderError) {
          logException(
            systemReminderError,
            '[Agent] Failed to generate system reminder (AGENTS.md may not be ingested)'
          );
        }
      }

      const existingTodos = sessionService.getLatestTodoState();
      const hasTodoList = Boolean(existingTodos?.todos?.todos?.length);
      // Ceiling must cover the largest threshold compared below. Canonical
      // history includes Script-owned UserOnly rows omitted from LLM history.
      const toolCallsSinceLastTodo = countToolCallsSinceLastTodoWrite(
        canonicalHistory,
        Math.max(TODO_WRITE_SUGGEST_THRESHOLD, TODO_STALE_THRESHOLD)
      );

      if (todoWriteEnabled) {
        if (
          shouldSuggestTodoWrite({
            todoWriteEnabled,
            isNudgeExempt: isTodoNudgeExempt,
            hasTodoList,
            toolCallsSinceLastTodo,
            suggestThreshold: TODO_WRITE_SUGGEST_THRESHOLD,
            // Post-summary scan: a copy behind the compaction anchor is
            // excluded from every request, so it must not suppress the nudge.
            alreadySuggested: historyContainsReminderAfterSummary(
              llmHistoryForReminders,
              TODO_WRITE_NOT_CALLED_REMINDER_LEAD,
              this.lastSummaryRef
            ),
          })
        ) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: buildTodoWriteSuggestion(getEffectiveToolExecutionMode()),
          });
          // Resume runs discard the context message, so the nudge is not
          // actually delivered there; leave the latch unset so the mid-turn
          // gate can still fire during the resumed turn.
          todoSuggestionSent = isPromptTurn;
        } else if (
          shouldSendStaleTodoReminder({
            todoWriteEnabled,
            isNudgeExempt: isTodoNudgeExempt,
            todoState: existingTodos,
            toolCallsSinceLastTodo,
            staleThreshold: TODO_STALE_THRESHOLD,
          })
        ) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: buildStaleTodoReminder(toolCallsSinceLastTodo),
          });
          // Resume runs discard the context message, so allow the mid-turn
          // gate to deliver the reminder at the next safe boundary instead.
          todoStaleReminderSent = isPromptTurn;
        }
      }

      // Only prompts the user sent announce the open file, matching the
      // user-role history the dedupe reads. System-authored turns, such as
      // background task completions, are not the user looking at a file.
      if (
        isPromptTurn &&
        (role ?? MessageRole.User) === MessageRole.User &&
        userMessageRun?.continuation === undefined
      ) {
        const openFileReminderText = this.getOpenFileReminder(
          userMessageRun?.activeFile,
          llmHistoryForReminders
        );
        // The opened-file path is per-session, per-focus-switch state. Its
        // own reminder row sits between the context message and the user
        // turn, so the first-context endpoint remains on the workspace-state
        // reminder instead of caching open-file state.
        if (openFileReminderText) {
          openFileReminder = buildLlmOnlyReminder(openFileReminderText);
        }
      }

      const fileTracker = getFileTimestampTracker();
      let fileAccessSeq = 0;
      try {
        const fileChangeReminder = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.FileChanges,
          run: planFileChangeReminder,
        });
        if (fileChangeReminder) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: wrapInSystemReminder(`\n${fileChangeReminder.text}\n`),
          });
          fileAccessSeq = fileChangeReminder.accessSeq;
        }
      } catch (error) {
        logWarn('[Agent] Failed to check for file changes', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }

      // Add worktree context reminder if running in a worktree
      const worktreeInfo = getExecRuntimeConfig().getWorktreeInfo();
      if (worktreeInfo) {
        stableContextBlocks.push({
          type: MessageContentBlockType.Text,
          text: wrapInSystemReminder(
            `\n${formatWorktreeReminder(worktreeInfo)}\n`
          ),
        });
      }

      let missionFileServiceForContext:
        | ReturnType<typeof getMissionFileService>
        | undefined;
      let pendingCanonicalArtifactLayoutNotice: ArtifactLayoutMarker | null =
        null;
      let pendingReviewedHandoffCount: number | undefined;
      if (
        isMissionOrchestratorSession(sessionService.getCurrentSessionTags?.())
      ) {
        stableContextBlocks.push({
          type: MessageContentBlockType.Text,
          text: wrapInSystemReminder(
            'REMINDER: You are the orchestrator. Your role is to plan, design worker systems, and steer execution. Do NOT implement code yourself. When the user asks for changes or fixes, utilize workers to perform the implementations. Focus on high-level planning, task delegation, and steering the mission to success.'
          ),
        });

        try {
          const missionSessionId =
            getSessionService().getDecompMissionId() ?? sessionId;
          const missionFileService = getMissionFileService(missionSessionId);
          missionFileServiceForContext = missionFileService;

          if (mode.kind === AgentTurnKind.User && !isSideChat) {
            try {
              await missionFileService.ensurePlanningState(
                getAgentWorkingDirectory()
              );
            } catch (error) {
              logException(
                error,
                '[Agent] Failed to persist planning mission artifacts'
              );
            }
          }

          const missionArtifactsExist =
            await missionFileService.hasMissionArtifacts();
          if (missionArtifactsExist) {
            const missionDir = missionFileService.getMissionDir();
            stableContextBlocks.push({
              type: MessageContentBlockType.Text,
              text: wrapInSystemReminder(
                `MISSION CONTEXT: The current mission directory is ${missionDir}. All mission artifacts (features.json, AGENTS.md, etc.) are located there.`
              ),
            });
            pendingCanonicalArtifactLayoutNotice = isSideChat
              ? null
              : await missionFileService.getPendingCanonicalArtifactLayoutNotice();
            if (pendingCanonicalArtifactLayoutNotice) {
              stableContextBlocks.push({
                type: MessageContentBlockType.Text,
                text: wrapInSystemReminder(
                  buildCanonicalArtifactLayoutNotice({
                    marker: pendingCanonicalArtifactLayoutNotice,
                    missionDir,
                  })
                ),
              });
            }

            // If the last StartMissionRun was cancelled (paused), inject resume context
            // Collecting marks handoffs reviewed, so only a prompt collects.
            const rawHistory = this.params.getConversationHistory();
            if (isPromptTurn && wasLastStartMissionRunCancelled(rawHistory)) {
              try {
                const [state, interruptedWorkerSessionId, handoffResult] =
                  await Promise.all([
                    missionFileService.readState(),
                    missionFileService.getInterruptedWorkerSessionId(),
                    isSideChat
                      ? { workerHandoffs: [], reviewedHandoffCount: undefined }
                      : collectNewWorkerHandoffs({ missionFileService }),
                  ]);
                pendingReviewedHandoffCount =
                  handoffResult.reviewedHandoffCount;
                if (state?.state === MissionState.Paused) {
                  const inProgressFeature =
                    await missionFileService.getInProgressFeature();
                  stableContextBlocks.push({
                    type: MessageContentBlockType.Text,
                    text: getMissionPausedReminder(
                      interruptedWorkerSessionId,
                      inProgressFeature,
                      handoffResult.workerHandoffs
                    ),
                  });
                }
              } catch (error) {
                logWarn('[Agent] Failed to build paused mission reminder', {
                  cause: error,
                });
              }
            }
          }
        } catch (error) {
          logWarn('[Agent] Failed to inject mission context', {
            cause: error,
          });
        }
      }

      userMessageContent.push(
        ...(preparedUserMessage?.blocks ??
          buildUserMessageContentWithAttachedImageReminder({
            text: message,
            content,
            images,
            files,
            sessionTags: sessionService.getCurrentSessionTags(),
          }))
      );

      // Text nobody typed into the session tags no file: a path it names is
      // its writer's to pick, not the user's, so nothing is opened for it.
      if (!literalText) {
        try {
          const cwd = getAgentWorkingDirectory();
          const reminders = await withTurnInitializationStep({
            sessionId,
            step: AgentInitializationStep.TaggedPaths,
            run: () => buildTaggedPathReminderBlocks(message, cwd),
          });
          if (reminders.length) {
            stableContextBlocks.push(...reminders);
            logInfo('[Agent] Injected tagged path reminders', {
              count: reminders.length / 2,
            });
          }
        } catch (e) {
          logWarn('[Agent] Failed injecting tagged-file reminders', {
            error: e,
          });
        }
      }

      if (additionalContentBlocks && additionalContentBlocks.length > 0) {
        logInfo('[Agent] Injected additional content blocks', {
          count: additionalContentBlocks.length,
        });
      }

      const freshSettings = getSettingsService();
      Metrics.addToCounter(Metric.CLI_USER_MESSAGE_COUNT, 1, {
        reasoningEffort,
        autoAcceptRiskLevel: freshSettings.getAutonomyLevel(),
        modelId: prePrimeModelId,
      });

      const contextMessageContent = assembleContextMessageContent(
        stableContextBlocks,
        volatileContextBlocks,
        { pinCachePrefix: isFirstMessage }
      );

      const userMessageId = messageId ?? generateUUID();
      // The rows a prompt owns (hook context, context message) are keyed to it,
      // so a retry finds them. A fork before the prompt drops its hook rows;
      // its context rows stay, as the prefix of the request that carried it.
      // A delivered revision stands, with the bookkeeping that advanced for
      // it, unless the context row announces a state change (a catalog, auth
      // or skills delta, a refreshed environment): planned
      // against the rows in view, it is owed even if an older revision says
      // the same. A revision is superseded for a context row by an access to a
      // file it warns about after it was written (the path-only warning then
      // reports a later change in the same words), and for a hook row by a
      // later prompt's hook row or compaction's SessionStart row (hook output
      // is not planned, so the newer stands). Rows the interrupted attempt
      // appended itself (request reminders, an answer) supersede nothing.
      const isOwnedRowIdTaken = (id: string) =>
        rowInView(id) !== undefined || sessionService.hasPersistedMessage(id);
      const contextMessageId =
        contextMessageContent.length > 0
          ? planPromptOwnedRowId({
              baseId: promptContextMessageId(userMessageId),
              blocks: contextMessageContent,
              retained: retainedHistoryForReminders,
              superseded: (revision) =>
                fileTracker.accessFollowsContextRow(fileAccessSeq, revision.id),
              reusable: !announcesStateChange,
              isTaken: isOwnedRowIdTaken,
            })
          : undefined;

      const conversationHistory = this.params.getConversationHistory();
      const messageIndex =
        conversationHistory.length +
        (contextMessageId ? 1 : 0) +
        (openFileReminder ? 1 : 0);
      const snapshotService = getFileSnapshotService();
      snapshotService.setMessageContext(userMessageId, messageIndex);

      // Hook context is model input, so it persists in request order: a reload
      // that dropped it would shift later messages and re-bill the prefix.
      const hookContextRows: {
        event: (typeof HOOK_CONTEXT_EVENTS)[number];
        text: string;
        message: FactoryDroidMessage;
        action: StateAction;
      }[] = [];
      const addHookContext = (
        event: (typeof HOOK_CONTEXT_EVENTS)[number],
        text: string
      ): void => {
        const id = planHookContextRowId({
          userMessageId,
          event,
          text,
          retained: retainedHistoryForReminders,
          isTaken: isOwnedRowIdTaken,
        });
        if (id !== undefined) {
          const row = { event, text, ...buildLlmOnlyReminder(text, { id }) };
          hookContextRows.push(row);
          batchActions.push(row.action);
        }
        logInfo('[Agent] Injected hook context', {
          sessionId,
          name: event,
          length: text.length,
          outcome: id === undefined ? 'reused' : 'inserted',
        });
      };

      // SessionStart hooks run during session creation/loading, but their
      // context should not be consumed until a real user message is submitted.
      // A refused row returns it to the session it is consumed from here.
      const sessionStartContextOwner = sessionService.getCurrentSessionId();
      if (isPromptTurn) {
        const sessionStartContext =
          sessionService.consumePendingSessionStartContext();
        if (sessionStartContext) {
          addHookContext(HookEventName.SessionStart, sessionStartContext);
        }
        if (hookContext) {
          addHookContext(HookEventName.UserPromptSubmit, hookContext);
        }
      }

      // Keep fetching billing for every model, including BYOK, without
      // delaying first inference. Only eligible 402 recovery, mission turns
      // (which reuse the limits their access gate fetched), and sessions
      // waiting to return to Standard wait for the network.
      // Started before the submitted messages are saved so the two overlap.
      const droidCoreOverageSnapshotPromise: Promise<DroidCoreOverageSnapshot> =
        withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.BillingLimits,
          run: () =>
            resolveDroidCoreOverageSnapshot(billingLimitsRaw ?? undefined),
        }).catch((error: unknown) => {
          // resolveDroidCoreOverageSnapshot already degrades to the null
          // snapshot internally; this guards the detached promise against
          // any future throw so it can never surface as an unhandled
          // rejection while nobody is awaiting it.
          logWarn(
            '[Agent] Billing limits step failed; assuming not exhausted',
            {
              cause: error,
            }
          );
          return UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT;
        });

      // A prompt the transcript holds is answered on the history holding it:
      // nothing is inserted or saved for it.
      if (!isPromptTurn) {
        // The prompt's reminder from an earlier attempt still owes this turn
        // the progress update.
        const promptIndex = retainedHistoryForReminders.findIndex(
          (row) => row.id === messageId
        );
        ledgerRemindedThisTurn =
          promptIndex >= 0 &&
          retainedHistoryForReminders
            .slice(promptIndex + 1, promptIndex + 2)
            .some(isLedgerMessageReminder);
      }
      if (isPromptTurn) {
        // A side chat's instruction goes ahead of its question: read last, the
        // model answers the instruction ("Ready for your side question.")
        // instead of the question. The request-time call then finds it in
        // view and only renews it once a compaction has summarized it away.
        await persistBtwForkReminder();

        const contextRow = contextMessageId
          ? buildLlmOnlyContextRow(contextMessageId, contextMessageContent)
          : undefined;
        if (contextRow) {
          fileTracker.recordContextRow(contextRow.message.id);
          batchActions.push(contextRow.action);
          systemInfoRefreshOwed = true;
        }

        if (openFileReminder) {
          batchActions.push(openFileReminder.action);
        }

        batchActions.push({
          type: 'ADD_USER_MESSAGE',
          content: userMessageContent,
          id: userMessageId,
          role: (role as MessageRole) ?? MessageRole.User,
          ...(sender ? { sender } : {}),
          ...(author ? { author } : {}),
          ...(mentions ? { mentions } : {}),
          ...(docCommentThread ? { docCommentThread } : {}),
          ...(literalText ? { literalText } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(userMessageSource ? { userMessageSource } : {}),
          ...(visibility && {
            visibility: visibility as MessageVisibility,
          }),
        });

        const userMessageToEmit = {
          id: userMessageId,
          role: (role as MessageRole) ?? MessageRole.User,
          content: userMessageContent,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          interactionMode: sessionService.getInteractionMode(),
          ...(userMessageSource ? { userMessageSource } : {}),
          ...(sender ? { sender } : {}),
          ...(author ? { author } : {}),
          ...(mentions ? { mentions } : {}),
          ...(docCommentThread ? { docCommentThread } : {}),
          ...(literalText ? { literalText } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(visibility && {
            visibility: visibility as MessageVisibility,
          }),
        };

        const parentId = sessionService.getParentMessageId() ?? undefined;

        // The try holds every append of the submission, in view order, so a
        // failure it records is always a save failure, never a later step's,
        // and the actions kept are exactly the rows the transcript holds.
        const rowsAheadOfPrompt = [
          ...hookContextRows,
          ...(contextRow ? [contextRow] : []),
          ...(openFileReminder ? [openFileReminder] : []),
        ];
        const keptActions: StateAction[] = [];
        let persistenceFailure: { error: unknown } | undefined;
        const leftBoundSession = (): boolean =>
          boundSessionId !== undefined &&
          sessionService.getCurrentSessionId() !== boundSessionId;
        // A prompt bound to a session is written only while that session is
        // current, checked as each write starts: a load that replaced it
        // while the turn was prepared leaves the prompt unsaved, a refusal a
        // resend may get past, so nothing is recorded under its id.
        const appendSubmitted: typeof sessionService.appendMessage = (
          row,
          meta
        ) => {
          if (leftBoundSession()) {
            throw new MetaError(
              'The session this prompt belongs to is no longer current'
            );
          }
          return sessionService.appendMessage(row, meta);
        };
        // The rows ahead of the prompt saved in order, so the hook rows past
        // the kept ones are the unsaved ones. UserPromptSubmit output comes
        // with the prompt again; SessionStart context has no other source,
        // and goes back to the session it was consumed from.
        const restoreUnsavedSessionStartContext = (): void => {
          const unsavedSessionStart = hookContextRows
            .slice(keptActions.length)
            .find((row) => row.event === HookEventName.SessionStart);
          if (unsavedSessionStart) {
            sessionService.restorePendingSessionStartContext(
              sessionStartContextOwner,
              unsavedSessionStart.text
            );
          }
        };
        const unsavedSubmission = (
          refusal: unknown
        ): SubmittedMessageNotSavedError =>
          new SubmittedMessageNotSavedError(
            getI18n().t('errors:agent.submittedMessageNotSaved'),
            {
              // A disk already refused is why the save failed, so the turn
              // ends as a full disk ends it.
              refusal: diskRefusal ?? refusal,
              messageId: userMessageId,
              requestId,
            }
          );
        try {
          for (const { message: row, action } of rowsAheadOfPrompt) {
            await appendSubmitted(row, {
              compactionSummaryId: this.lastSummaryRef?.id,
            });
            keptActions.push(action);
          }
          await appendSubmitted(userMessageToEmit, {
            compactionSummaryId: this.lastSummaryRef?.id,
            requestId,
            isUserSubmission: userMessageRun?.userMessageSource !== undefined,
          });
        } catch (error) {
          persistenceFailure = { error };
        }
        // Each write above yields, and a load can make another session
        // current before one returns. The rows the transcript took stay in
        // the session the prompt is bound to. The one current now ran no
        // part of this turn: its history and its listeners take nothing of
        // the submission, it is shown no notice, and none of its state is
        // settled or restored on the turn's behalf.
        if (leftBoundSession()) {
          // What this turn still holds was owed to the session it left.
          systemInfoRefreshOwed = false;
          if (!persistenceFailure) {
            // The prompt is saved and nothing is sent, as when a Stop lands
            // before the first request.
            wasCancelled = true;
            this.turnExit.ending = AgentTurnEnding.Cancelled;
            return true;
          }
          submittedMessageNotSaved = true;
          restoreUnsavedSessionStartContext();
          // The host still releases what it holds under the prompt's id.
          const unsaved = unsavedSubmission(persistenceFailure.error);
          this.params.onSubmittedMessageRefused?.(unsaved);
          throw unsaved;
        }
        // The prompt's reminders are saved directly after it, so no notice
        // written while the turn starts lands between them. They are the
        // CLI's rows, not the submission: a failure leaves the message saved.
        const messageReminders = persistenceFailure
          ? []
          : getMessageReminders(
              sessionService.getCurrentSessionTags(),
              userMessageToEmit,
              { workstreamTasks: () => sessionService.getWorkstreamTasks() }
            );
        for (const reminder of messageReminders) {
          // A session switched in during an append keeps its own transcript.
          if (sessionService.getCurrentSessionId() !== sessionId) break;

          const reminderRow = buildLlmOnlyReminder(reminder.text, {
            harnessReminder: reminder.harnessReminder,
          });
          try {
            await sessionService.appendMessage(reminderRow.message, {
              compactionSummaryId: this.lastSummaryRef?.id,
            });
          } catch (error) {
            logException(error, '[Agent] Failed to persist a message reminder');
            break;
          }

          batchActions.push(reminderRow.action);
          if (reminder.harnessReminder === HarnessReminder.LedgerProgress) {
            ledgerRemindedThisTurn = true;
          }
        }
        // The open-file reminder is the one row saved after the context
        // message, so its own failure leaves the context message saved.
        const contextMessageSaved =
          keptActions.length >=
          rowsAheadOfPrompt.length - (openFileReminder ? 1 : 0);

        let skippedFolders: readonly string[] = [];
        if (contextMessageSaved) {
          // A refresh that could not be collected is in no row.
          systemInfoRefreshOwed =
            needsSystemInfoRefresh && !systemInfoRefreshCollected;
          if (preparedTurnDynamicDiscoveryReminder) {
            skippedFolders = acknowledgeDynamicDiscoveryReminder(
              preparedTurnDynamicDiscoveryReminder
            );
          }
          if (
            pendingCanonicalArtifactLayoutNotice &&
            missionFileServiceForContext
          ) {
            try {
              await missionFileServiceForContext.markCanonicalArtifactLayoutNoticeShown();
            } catch (error) {
              logWarn(
                '[Agent] Failed to mark canonical artifact layout notice shown',
                { cause: error }
              );
            }
          }
          if (
            pendingReviewedHandoffCount !== undefined &&
            missionFileServiceForContext
          ) {
            try {
              await markWorkerHandoffsReviewed(
                missionFileServiceForContext,
                pendingReviewedHandoffCount
              );
            } catch (error) {
              logWarn('[Agent] Failed to mark worker handoffs reviewed', {
                cause: error,
              });
            }
          }
        }

        // A message the transcript cannot replay is never answered. Before
        // the save is confirmed only the size admission check may classify
        // it, and that pick does not outlive a failed save.
        if (persistenceFailure) {
          submittedMessageNotSaved = true;
          // What this submission consumed on the session's behalf outlives
          // the refused message: the hook context and context rows the
          // transcript holds join history under the prompt's owned ids, so a
          // retry finds them, and an unsaved SessionStart row is collected
          // again next turn (the turn's end sees to an unsaved context
          // message). As for an oversized message, a pick the size admission
          // classified on this message is not kept. Each step runs on its
          // own, and none may replace the save failure the turn reports.
          const restoreSteps = [
            () => {
              if (keptActions.length > 0) this.params.updateAction(keptActions);
            },
            restoreUnsavedSessionStartContext,
            () => {
              if (routerPickBeforeAdmission === undefined) {
                sessionService.clearEffectiveFactoryRouterModel();
              }
            },
          ];
          for (const restore of restoreSteps) {
            try {
              restore();
            } catch (error) {
              logException(
                error,
                '[Agent] Failed to restore session state after an unsaved message'
              );
            }
          }
          const unsaved = unsavedSubmission(persistenceFailure.error);
          this.refuseSubmittedMessage(unsaved);
          throw unsaved;
        }

        // The live history and listeners take the submitted messages only
        // once the transcript holds them, so a later request cannot send a
        // message the transcript refused; the session context kept above is
        // all a failed append leaves behind.
        this.params.updateAction(batchActions);
        agentEventBus.emit(AgentEvent.UserMessage, {
          message: { ...userMessageToEmit, parentId },
          sessionId,
          requestId,
        });
        this.noticeSkippedFolders(skippedFolders);
      }

      if (userMessageRun?.coalesced && userMessageRun.messageId !== undefined) {
        this.params.onCoalescedUserMessagePersisted?.(userMessageRun.messageId);
      }

      // The turn's disk refusal, read above, is raised after the message is
      // handed to the transcript, so a refused turn keeps its input and
      // settles the request that sent it like any taken message; and before
      // any model request or tool, so a full disk refuses only the work,
      // through the catch below like any other turn failure.
      if (diskRefusal) throw diskRefusal;

      // Titling writes the session's settings and calls a model, so only an
      // admitted turn names its session. A session no title step has named yet
      // is still owed its first title, even when an earlier prompt was stored
      // and refused before it was admitted. Titling is best effort: a failure
      // here never fails the turn.
      if (isPromptTurn) {
        void (async () => {
          if (
            !shouldGenerateAutomaticTitleForSubmittedMessage({
              hasPriorVisibleUserMessage:
                hasPriorVisibleUserMessage &&
                !(
                  sessionService.getSessionTitleAutoStage(sessionId) === null &&
                  isSessionPlaceholderTitle(
                    sessionService.getSessionTitle(sessionId) ?? ''
                  )
                ),
              role,
              visibility,
              literalText,
            }) ||
            sessionService.isSessionTitleManuallySet(sessionId)
          ) {
            return;
          }
          const titleFormatter = getPullRequestReviewTitleFormatter(
            sessionService.getCurrentSessionTags()
          );
          const formatTitle = titleFormatter?.format;
          const title = await sessionService.generateSessionTitle(message, {
            formatTitle,
          });
          if (title) {
            agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
              sessionId,
              title,
              updateType: SessionTitleUpdateType.FirstUserMessage,
            });
          }
          if (sessionService.isCurrentSessionBtwFork) return;
          const llmTitle = await generateAndUpdateSessionTitle({
            sessionId,
            stage: SessionTitleAutoStage.FirstMessage,
            firstUserText: message,
            formatTitle,
            titlePrefix: titleFormatter?.prefix,
          });
          if (llmTitle) {
            agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
              sessionId,
              title: llmTitle,
              updateType: SessionTitleUpdateType.LlmGenerated,
            });
          }
        })().catch((error: unknown) => {
          logException(
            error,
            '[Agent] Failed to generate first-message session title'
          );
        });
      }

      const needsStandardRestoreCheck =
        mode.kind !== 'resume' &&
        (await hasPendingStandardRestore({ sessionId, sessionService }));
      let droidCoreOverageSnapshotSettled: DroidCoreOverageSnapshot | null =
        billingLimitsRaw
          ? await droidCoreOverageSnapshotPromise
          : needsStandardRestoreCheck
            ? await withTimeout(
                droidCoreOverageSnapshotPromise,
                STANDARD_RESTORE_BILLING_TIMEOUT_MS
              ).catch((error: unknown) => {
                logWarn(
                  '[Agent] Billing limits did not arrive in time; staying on Droid Core this turn',
                  { cause: error }
                );
                return UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT;
              })
            : null;
      void droidCoreOverageSnapshotPromise.then((snapshot) => {
        droidCoreOverageSnapshotSettled = snapshot;
      });

      let pendingToolExecutionModeReminder: string | undefined;
      // A mission orchestrator hears which agents a person renamed. Listing
      // them is slower than the rest of the turn's start, so no request
      // waits for it: each request boundary tells what was found by then,
      // this turn or a later one.
      if (mode.kind !== 'resume') {
        startMissionAgentRenameCheck(
          sessionId,
          sessionService.getCurrentSessionTags()
        );
      }
      // Mission limits are already available, so derive their snapshot
      // before priming without another network wait. Other turns do not
      // wait for billing here; later tool rounds can use the settled result.
      if (mode.kind !== 'resume') {
        const proactiveSwap = droidCoreOverageSnapshotSettled
          ? await reconcileDroidCoreRouting({
              sessionId,
              sessionService,
              snapshot: droidCoreOverageSnapshotSettled,
              hasPendingStandardRestore: needsStandardRestoreCheck,
              hasAttemptedSwap: hasAttemptedDroidCoreSwap,
              persistSystem: (text, messageVisibility) =>
                this.persistSystem(text, messageVisibility),
            })
          : { didSwap: false };
        if (proactiveSwap.didSwap) {
          hasAttemptedDroidCoreSwap = true;
        }
        await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.RouterPriming,
          run: () =>
            sessionService.primeForMessage(
              this.buildRouterPrimeInput(sessionId)
            ),
        });

        if (isUnprimedFactoryRouterTurn) {
          ({ modelSetting, modelConfig, provider, reasoningEffort } =
            resolveTurnModelContext(sessionService));
          telemetryClient.setModelId(modelSetting);
          ensureProviderLocks({
            sessionService,
            provider,
            isCustomModel: modelConfig.isCustom,
          });
        }

        // After priming so Auto Model sessions resolve against the routed
        // pick. The mode then stays fixed for every request in this turn.
        const toolExecutionModeTransition =
          sessionService.refreshToolExecutionModeForActiveModel();
        // Direct when no Script worker is available, whatever the session
        // resolved; the tool surface and retained catalogs follow this.
        const effectiveToolExecutionMode = getEffectiveToolExecutionMode();
        if (
          toolExecutionModeTransition?.next === ToolExecutionMode.DirectOnly
        ) {
          await this.stopScriptRunsForDirectTools(sessionId);
        }
        // Compare against the mode the session last ran with, not the
        // effective mode read before the refresh. The effective mode also
        // changes when the service adopts a worker start record, at loop or
        // request entry; that change is not a mode transition and gets no
        // notice.
        if (
          toolExecutionModeTransition &&
          toolExecutionModeTransition.previous !== effectiveToolExecutionMode &&
          this.params
            .getConversationHistory()
            .some((entry) => entry.role === MessageRole.Assistant)
        ) {
          pendingToolExecutionModeReminder = wrapInSystemReminder(
            getToolExecutionModeTransitionText(effectiveToolExecutionMode)
          );
        }
      }

      // The system prompt inputs that can change within a turn. The prompt
      // is stale once any of them differs from the inputs it was built from.
      const readSystemPromptInputs = () => ({
        routerModelId: sessionService.getEffectiveFactoryRouterModel()?.modelId,
        missionV2PromptActive: hasMissionV2SessionTag(
          sessionService.getCurrentSessionTags()
        ),
        missionV2LedgerOn: isMissionV2LedgerOn(
          getMissionV2SessionTagMetadata(sessionService.getCurrentSessionTags())
        ),
        // These follow live flags, which the refresh started with the turn
        // can change mid-turn; they select the orchestrator's task and doc
        // guidance.
        workstreamTasks: sessionService.getWorkstreamTasks(),
        docCollab: isWorkstreamDocCollabM2Enabled(),
        // The orchestrator's first turn may create the local folder, which
        // drops the brief's machine list.
        missionV2OneMachine: getSpaceSyncService().isOneMachineOrchestrator(
          sessionId,
          sessionService.getCurrentSessionTags()
        ),
        migrationActivatedAt: getActiveMigrationRecord(sessionId)?.activatedAt,
        // Adopting a failed Script worker start at a request changes this
        // mid-turn, and the tool surface follows it per request.
        toolExecutionMode: getEffectiveToolExecutionMode(),
        // Preview, not resolve: reading inputs must not freeze the session
        // style; the rebuild's createSystemMessage does that.
        outputStylePrompt: previewSessionOutputStylePrompt(),
        // A new compaction summary captures the Machines section again.
        missionMachinesBaselineSummaryId:
          sessionService.peekMissionMachinesPromptBaseline()
            ?.compactionSummaryId,
      });
      type SystemPromptInputs = ReturnType<typeof readSystemPromptInputs>;
      let systemPromptInputs = readSystemPromptInputs();
      const staleSystemPromptInputs = (
        next: SystemPromptInputs
      ): (keyof SystemPromptInputs)[] =>
        (Object.keys(next) as (keyof SystemPromptInputs)[]).filter(
          (key) => next[key] !== systemPromptInputs[key]
        );
      let systemMessage = await withTurnInitializationStep({
        sessionId,
        step: AgentInitializationStep.SystemPrompt,
        run: () => this.llmCore.createSystemMessage(sessionId),
      });
      // Whose pinned prefix `systemMessage` carries: a model id, null for
      // none, or undefined when built for whatever the session model was.
      let systemMessagePinModelId: string | null | undefined;
      const rebuildSystemMessage = async (
        inputs = readSystemPromptInputs()
      ): Promise<void> => {
        systemPromptInputs = inputs;
        systemMessage = await this.llmCore.createSystemMessage(sessionId);
        systemMessagePinModelId = undefined;
      };

      const summarizeCore = createSummarizer();
      const summarize: SummarizeFn = async (args) => {
        let compactionModelIsCustom = !!modelConfig.isCustom;
        let compactionModelId: string | undefined;
        let refusedModelId: string | undefined;
        this.setState((prev) => ({
          ...prev,
          status: {
            ...prev.status,
            state: AgentStatusState.Compressing,
          },
        }));
        try {
          return await summarizeCore({
            ...args,
            onModelRequest: (modelId) => {
              compactionModelId = modelId;
              compactionModelIsCustom = !!findCustomModel(
                modelId,
                getSettingsService().getCustomModels()
              );
            },
            onRefusalRethrown: (modelId) => {
              refusedModelId = modelId;
            },
          });
        } catch (error) {
          failedCompaction = {
            error,
            isCustom: compactionModelIsCustom,
            modelId: compactionModelId,
            refusedModelId,
          };
          throw error;
        } finally {
          this.setState((prev) => ({
            ...prev,
            status: {
              ...prev.status,
              state: AgentStatusState.Thinking,
            },
          }));
        }
      };

      const runCompaction = async (
        // The reasons this loop runs: its own retry after a length rejection,
        // and the two a boundary triggers. A person's `/compress` runs the
        // manual flow instead, so it is not representable here.
        reason: CompressionTrigger | CompactionReason.ContextLimit,
        compactionParams: {
          conversationHistory: FactoryDroidMessage[];
          unfilteredMessages: FactoryDroidMessage[];
          systemMessage: TextBlock[];
          allTools: Anthropic.Tool[];
          sessionId: string;
          contextLimitFallbackModelId?: string;
          summarizePromptInput?: boolean;
        }
      ) => {
        getSessionController().setWorkingState(
          DroidWorkingState.CompactingConversation
        );

        telemetryClient.setCompactionReason(reason);
        const compactionStart = performance.now();
        logInfo('[Compaction] Start (agent)', {
          type: 'compaction',
          state: 'start',
          reason,
          source: 'agent',
        });

        // Snapshot + dispatch the localSignals pass BEFORE compaction mutates the
        // history. Fire-and-forget, isolated from the chat thread.
        getLocalSignalsService().trigger({
          sessionId: compactionParams.sessionId,
          messages: compactionParams.conversationHistory,
          triggerReason: 'compaction',
        });

        beginSessionCompression(compactionParams.sessionId);
        let compactionSystemInfo: SystemInfo | undefined;
        try {
          compactionSystemInfo = await getSystemInfo();
        } catch (e) {
          logException(
            e,
            '[Compaction] Failed to fetch system info for compaction'
          );
        }
        const controller = new AbortController();
        this.compactionAbortRef = controller;
        if (this.turnStopRequested) controller.abort();
        let compactionSucceeded = false;
        try {
          // A stop that landed during the system-info await ends compaction
          // before its PreCompact hooks or summarizer run.
          controller.signal.throwIfAborted();
          const summarizeForCompaction: SummarizeFn =
            compactionParams.contextLimitFallbackModelId
              ? (args) =>
                  summarize({
                    ...args,
                    contextLimitFallbackModelId:
                      compactionParams.contextLimitFallbackModelId,
                  })
              : summarize;
          const customModel = findCustomModel(
            modelSetting,
            getSettingsService().getCustomModels()
          );
          const result = await compactConversation({
            messages: compactionParams.conversationHistory,
            unfilteredMessages: compactionParams.unfilteredMessages,
            system: compactionParams.systemMessage,
            tools: compactionParams.allTools,
            sessionId: compactionParams.sessionId,
            modelProvider: provider,
            modelId: customModel?.model ?? modelSetting,
            baseModelId: customModel?.baseModelId,
            summarize: summarizeForCompaction,
            lastSummary: this.lastLlmSummaryRef,
            systemInfo: compactionSystemInfo,
            signal: controller.signal,
            compactThroughLatestSignedThinking:
              modelConfig.compactThroughLatestSignedThinking,
            summarizePromptInput: compactionParams.summarizePromptInput,
          });

          logInfo('[Compaction] Result', {
            numMessagesRemoved: result.removedCount,
            tokens: result.newSummaryTokens ?? 0,
          });

          const { newSummaryText, newSummaryAnchorIndex } = result;
          const commitsSummary =
            newSummaryText && typeof newSummaryAnchorIndex === 'number';
          // The screen keeps the segment this compaction just summarized;
          // only history through the *previous* LLM compaction's anchor is
          // hidden, so the first compaction hides nothing. The transcript is
          // the authority a resume reads, so the live path consults the same
          // records (before this compaction is appended) instead of the
          // in-memory refs, which a provider switch earlier in the turn
          // overwrites with its serialization baseline.
          const previousLlmCompaction = commitsSummary
            ? await sessionService.loadLatestLlmCompactionSummary(
                compactionParams.sessionId
              )
            : null;
          const commitSummary = commitsSummary
            ? await prepareCompactionSummary({
                sessionService,
                sessionId: compactionParams.sessionId,
                workingTokenLimit: skillsWorkingTokenLimit,
                history: this.params.getRawConversationHistory(),
                previousSummary: this.lastSummaryRef,
              })
            : null;
          // Last await before the commit: a stop that lands after the
          // summarizer returns still wins, nothing has been persisted yet,
          // and no await separates this check from the summary commit.
          controller.signal.throwIfAborted();

          if (result.removedCount > 0) {
            // The signal that escalated an Auto Model pick lives in the
            // history just summarized away. Drop the pick so the next prime
            // re-classifies the compacted transcript instead of leaving the
            // session pinned to the escalated model.
            const routedPick = sessionService.getEffectiveFactoryRouterModel();
            if (routedPick) {
              sessionService.clearEffectiveFactoryRouterModel();
              logInfo(
                '[Model-Router] Compaction dropped routed pick; re-routing',
                {
                  sessionId: compactionParams.sessionId,
                  previousModelId: loggableModelRef(routedPick.modelId),
                  reason,
                }
              );
            }
            this.releaseRefusalPin();
          }

          if (commitsSummary && commitSummary) {
            const hiddenThroughMessageId = deriveUiRenderCutoffMessageId(
              this.params.getRawConversationHistory(),
              previousLlmCompaction?.anchorMessage?.id
            );

            const newSummaryMeta = commitSummary({
              summaryText: newSummaryText,
              summaryTokens: result.newSummaryTokens ?? 0,
              summaryKind: CompactionSummaryKind.LlmSummary,
              anchorMessage: {
                id: result.newSummaryAnchorId,
                index: newSummaryAnchorIndex,
              },
              removedCount: result.removedCount,
              systemInfo: compactionSystemInfo,
              retainedLists: result.retainedLists,
            });
            restartSessionCompressAccrual(compactionParams.sessionId);
            transcriptMayHoldLlmSummary = true;
            this.setSummaryRefs({
              sessionId: compactionParams.sessionId,
              latest: newSummaryMeta,
              latestLlm: newSummaryMeta,
            });
            const compactionSummaryId = newSummaryMeta.id;

            // Persisted at the boundary, rather than at the summary anchor, so
            // clients render where this compaction happened, live and on reload.
            const notice = buildCompactionNotice(
              compactionSummaryId,
              result.summaryInputTokens
            );
            persistSystemHelper(
              this.params.updateAction,
              notice.text,
              notice.visibility,
              { messageId: notice.id }
            );

            // The compaction is committed, so the subagents it summarized
            // away are now owed an announcement to the next request. An
            // aborted or failed summarization never reaches here.
            markPendingCompactionRosterAnnouncement(
              compactionParams.sessionId,
              compactionSummaryId
            );

            const sessionStartContext =
              await sessionService.executeCompactionSessionStartHooks({
                sessionId: compactionParams.sessionId,
                signal: controller.signal,
              });
            if (sessionStartContext) {
              await persistCompactionSessionStartContext(
                this.params.updateAction,
                sessionStartContext,
                { compactionSummaryId, sessionId: compactionParams.sessionId }
              );
            }

            // Applied even when null: an anchor that no longer resolves in
            // the live history fails open, and a boundary from an earlier
            // compaction must not outlive it.
            this.params.setUiRenderCutoff?.(hiddenThroughMessageId);
            logInfo('[Compaction] Applied UI render cutoff after compaction', {
              cutoffMessageId: hiddenThroughMessageId ?? undefined,
              count: compactionParams.conversationHistory.length,
            });

            agentEventBus.emit(AgentEvent.SessionCompacted, {
              sessionId: compactionParams.sessionId,
              hiddenThroughMessageId,
              summaryId: compactionSummaryId,
              removedCount: result.removedCount,
            });
          }
          // A text-only turn can finish immediately after compaction. Keep
          // its manual exit in the retained transcript for the following turn.
          // Entry reminders wait for router priming at the request boundary.
          if (!sessionService.isSpecMode()) {
            await persistCurrentSpecModeReminder();
          }
          const compactionDurationMs = performance.now() - compactionStart;
          logInfo('[Compaction] End (agent succeeded)', {
            type: 'compaction',
            state: 'end',
            reason,
            source: 'agent',
            succeeded: true,
            durationMs: compactionDurationMs,
            numMessagesRemoved: result.removedCount,
            summaryOutputTokens: result.newSummaryTokens ?? 0,
          });
          compactionSucceeded = true;
          return result;
        } catch (failure) {
          // A summarizer whose last attempt a stop aborted can still throw
          // an ordinary error. A failure after the stop is the stop.
          const error: unknown = controller.signal.aborted
            ? controller.signal.reason
            : failure;
          const compactionDurationMs = performance.now() - compactionStart;
          if (isAbortError(error)) {
            logInfo('[Compaction] End (agent aborted)', {
              type: 'compaction',
              state: 'end',
              reason,
              source: 'agent',
              succeeded: false,
              durationMs: compactionDurationMs,
              closedReason: 'user_interrupt',
              // The failure the stop replaced, when the compaction did not
              // end as an abort itself.
              ...(isAbortError(failure)
                ? {}
                : {
                    cause: failure,
                    ...(extractEmptyResponseTelemetry(failure) ?? {}),
                  }),
            });
          } else {
            logException(error, '[Compaction] End (agent error)', {
              type: 'compaction',
              state: 'end',
              reason,
              source: 'agent',
              succeeded: false,
              durationMs: compactionDurationMs,
              ...(extractEmptyResponseTelemetry(error) ?? {}),
            });
          }
          failedCompaction =
            failedCompaction && failedCompaction.error === error
              ? { ...failedCompaction, reason }
              : { error, isCustom: !!modelConfig.isCustom, reason };
          throw error;
        } finally {
          this.compactionAbortRef = null;
          telemetryClient.clearCompactionReason();
          endSessionCompression(compactionParams.sessionId);

          if (compactionSucceeded) {
            getSessionController().setWorkingState(
              DroidWorkingState.StreamingAssistantMessage
            );
          }
        }
      };

      // Resume pending allow-listed tool_uses before making another LLM call.
      // The resumeLoop() entry point pre-filters via getResumablePendingToolItems(),
      // so we trust its output as the single source of truth.
      let resumeFromPendingTools = false;
      let pendingPluginSetupReminder = '';
      let pendingToolUseItems: ResumablePendingToolItem[] = [];
      let resumeAssistantMessageId = '';
      if (
        mode.kind === AgentTurnKind.Resume &&
        mode.pendingToolUseItems.length > 0
      ) {
        const batchIds = new Set(
          mode.pendingToolUseItems
            .map((item) => item.batchId)
            .filter((batchId): batchId is string => Boolean(batchId))
        );
        if (this.structuredOutputObligation) {
          const turnIds = new Set(
            mode.pendingToolUseItems
              .map((item) => item.turnId)
              .filter((turnId): turnId is string => Boolean(turnId))
          );
          if (
            turnIds.size !== 1 ||
            !turnIds.has(this.structuredOutputObligation.turnId) ||
            batchIds.size !== 1
          ) {
            throw new MetaError(
              'Cannot resume structured output because the pending tool batch does not match the active obligation turn and assistant message'
            );
          }
        }
        resumeAssistantMessageId =
          batchIds.size === 1 ? (batchIds.values().next().value ?? '') : '';
        if (!resumeAssistantMessageId) {
          // Legacy non-structured pending tools predate batch identifiers.
          const history = this.params.getConversationHistory();
          for (let i = history.length - 1; i >= 0; i--) {
            const msg = history[i];
            if (
              msg.role === 'assistant' &&
              Array.isArray(msg.content) &&
              msg.content.some((b) => isToolUseBlock(b))
            ) {
              resumeAssistantMessageId = msg.id;
              break;
            }
          }
        }

        pendingToolUseItems = mode.pendingToolUseItems;
        resumeFromPendingTools = true;
        logInfo(
          '[Agent] Detected pending tools from interrupted session, will resume execution',
          {
            count: pendingToolUseItems.length,
            toolIds: pendingToolUseItems.map((t) => t.name),
          }
        );
      }

      // Folds queued input into the turn: what the queue holds now, or input
      // the caller already took from it.
      const drainAndInjectQueuedUserMessages = async (
        alreadyDrained?: readonly QueuedUserMessageRunParams[]
      ): Promise<boolean> => {
        const drained =
          alreadyDrained ?? (await this.params.drainAllQueuedUserMessages?.());
        if (!drained?.length) {
          return false;
        }
        // A tool-catalog wake folded into a running turn is stale: that
        // turn's own start superseded the arm it was delivering.
        const steering = drained.filter((queued) => {
          if (queued.lateToolCatalogWake === undefined) return true;
          if (queued.messageId !== undefined) {
            this.params.onQueuedUserMessageRejected?.(queued.messageId);
          }
          return false;
        });
        if (steering.length === 0) {
          return false;
        }
        const injection = await injectQueuedUserMessages({
          drained: steering,
          sessionId,
          userMessageSource,
          compactionSummaryId: this.lastSummaryRef?.id,
          updateAction: this.params.updateAction,
          getOpenFileReminder: (activeFile) =>
            this.getOpenFileReminder(
              activeFile,
              this.params.getConversationHistory()
            ),
          onCoalescedUserMessagePersisted:
            this.params.onCoalescedUserMessagePersisted,
          // Background completions and other loop-generated turns arrive
          // through this queue too, but only a user request lifts the
          // step-down and ends a run of repeated tool calls.
          onUserRequestInjected: () => {
            setReasoningEffortStepDown(undefined);
            consecutiveIdenticalToolTurns = 0;
            lastToolCallSignature = null;
            lastToolResultSignature = null;
          },
          onLedgerReminderPersisted: () => {
            ledgerRemindedThisTurn = true;
          },
          admitUserMessage: async (queuedMessage, queued) => {
            // A message no hook is asked about is sized with no await ahead
            // of it, as on dev: the session current as the drain reached it
            // is the one whose model it is sized for.
            const admission = this.asksNoPromptHook(queued, queuedMessage.id)
              ? { hookContext: undefined }
              : await this.admitTakenMessage(queued, queuedMessage.id);
            return admission &&
              !(await this.refuseOversizedUserMessage(
                queuedMessage,
                queued.requestId,
                { mayRoute: true }
              ))
              ? admission
              : null;
          },
          getHistoryInView: () => {
            const history = this.params.getConversationHistory();
            return history.slice(
              resolveSummarySuffixStart(history, this.lastSummaryRef)
            );
          },
          onMessageNotSaved: (unsaved) => this.refuseSubmittedMessage(unsaved),
          isTurnStopped: () => this.turnStopRequested,
        });
        userMessageSource = injection.userMessageSource;
        // Tool calls dispatched from here on may act on what they asked.
        addTurnContributors(injection.authors);
        return injection.injected;
      };
      injectQueuedUserMessagesAtTurnEnd = drainAndInjectQueuedUserMessages;

      // Returns true when the failed turn should be re-sent on the next Auto
      // Model router candidate, which is already promoted.
      const promoteAutoModelFallback = (error: unknown): boolean => {
        // Stop Auto on a managed gate rejection; custom endpoints may rotate.
        if (
          !modelConfig.isCustom &&
          (isProxyGateForbiddenError(error) ||
            getReasoningEffortPolicyRejectionMessage(error) !== undefined)
        ) {
          return false;
        }
        const reason = getAutoModelFallbackReason(error);
        if (!reason) return false;
        const promoted = sessionService.promoteFactoryRouterFallback(reason);
        if (!promoted) return false;
        // A pending refusal-retry override outranks the router pick at the
        // loop head, so leaving it set would re-send on the same model.
        refusalRetry.pending = null;
        this.retractInFlightAssistantMessage();
        Metrics.addToCounter(Metric.ROUTING_FALLBACK_COUNT, 1, {
          source: loggableModelRef(promoted.previousModelId),
          modelId: loggableModelRef(promoted.modelId),
          reason,
        });
        logInfo('[Agent] Retrying Auto Model turn with fallback', {
          sessionId,
          previousModelId: loggableModelRef(promoted.previousModelId),
          modelId: loggableModelRef(promoted.modelId),
          type: reason,
        });
        return true;
      };

      // A BYOK turn whose refusal retry crossed onto a Factory-managed model
      // must not surface a Factory 402/auth failure (e.g. no active Factory
      // subscription) or pause a mission; drop the override and restore the
      // original BYOK refusal so the continuation rung can still rescue the
      // turn on the user's BYOK model.
      const recoverByokManagedRefusalRetry = (retryErr: unknown): unknown => {
        const active = refusalRetry.pending;
        if (
          !active ||
          !active.fromCustomModel ||
          modelConfig.isCustom ||
          !isFactoryManagedBillingOrAuthError(retryErr)
        ) {
          return undefined;
        }
        const { fromModel, modelOverride, originalError } = active;
        logWarn(
          '[Agent] Managed refusal retry unavailable on Factory billing/auth; restoring BYOK model',
          {
            modelId: loggableModelRef(fromModel),
            fallbackModelId: modelOverride,
            cause: retryErr,
          }
        );
        modelSetting = fromModel;
        modelConfig = getTuiModelConfig(modelSetting);
        provider = modelConfig.modelProvider;
        telemetryClient.setModelId(modelSetting);
        refusalRetry.pending = null;
        return originalError;
      };

      if (!resumeFromPendingTools) {
        await drainAndInjectQueuedUserMessages();
      }

      let preSendCompactionAttempted = false;
      // A refusal of an in-place retry below is carried to the next
      // iteration, which rethrows it before sending anything: a content
      // refusal into the refusal ladder, a context refusal into context-limit
      // recovery. The context case runs once until a send succeeds: recovery
      // re-persists reminders, so compaction always has a message to
      // summarize and would never end the cycle itself. A retry handed to
      // the loop head to rebuild its request (`handedOff`) counts the same.
      // `compactions` caps the cycle at two whatever path each refusal took,
      // since a refusal-ladder resample in between sends from the loop head.
      const retryRefusal: {
        pending?: unknown;
        carried: boolean;
        handedOff: boolean;
        compactions: number;
      } = {
        carried: false,
        handedOff: false,
        compactions: 0,
      };

      // A nudge the loop could not append ends the turn: as the user's stop
      // when one was requested, otherwise as the completed response it would
      // have continued, its unsettled catalog handed to the idle wake. Falling
      // through to a later nudge would retry the append the helper just
      // refused and send the request it declined.
      const endTurnAfterRefusedNudge = (
        catalogSettlements: readonly LateToolCatalogSettlement[]
      ): void => {
        if (this.turnStopRequested) {
          wasCancelled = true;
          progressOutcome = AgentPhaseOutcome.Cancelled;
          this.turnExit.ending = AgentTurnEnding.NudgeRefusedByStop;
          return;
        }
        pendingCatalogSettlements = catalogSettlements;
        progressOutcome = AgentPhaseOutcome.Success;
        this.turnExit.ending = AgentTurnEnding.NudgeNotSaved;
      };

      // Agent loop
      while (true) {
        const iterationSpan = startAgentIteration(sessionId);
        try {
          // Resume interrupted tool execution: skip LLM call, re-execute
          // the pending tools, persist results, and continue the loop.
          if (resumeFromPendingTools) {
            resumeFromPendingTools = false;

            // The stop settles these calls as cancelled, though its
            // cancellation may still be running; running them now would ask
            // again and record a second result.
            if (this.turnStopRequested) {
              wasCancelled = true;
              progressOutcome = AgentPhaseOutcome.Cancelled;
              this.turnExit.ending = AgentTurnEnding.Cancelled;
              break;
            }

            const {
              wasCancelled: toolExecCancelled,
              shouldStopAfterTools,
              specHandoffPayload,
              pluginSetupReminder,
            } = await this.executeToolsAndPersist(
              pendingToolUseItems,
              resumeAssistantMessageId,
              sessionId
            );

            // Behind the results: a row between a call and its result would
            // make a reload answer the call twice.
            await this.settleMcpReadiness(mode.mcpStatusWarning, sessionId);

            // Refreshed instructions go behind the resumed tool results,
            // without inventing a prompt or replaying hooks, only once the
            // transcript holds both; until then the refresh stays owed to the
            // next turn. A row the transcript lacks would be answered here
            // and missing from every later process's history.
            if (systemInfoRefreshCollected && contextMessageId) {
              const contextRowStored = await this.appendLlmOnlyContextMessage(
                sessionId,
                contextMessageId,
                contextMessageContent
              );
              if (contextRowStored) systemInfoRefreshOwed = false;
            }

            if (toolExecCancelled) {
              await this.finalizePluginSetupReminder(
                pluginSetupReminder || pendingPluginSetupReminder,
                false
              );
              pendingPluginSetupReminder = '';
              progressOutcome = AgentPhaseOutcome.Cancelled;
              this.turnExit.ending = AgentTurnEnding.ToolCancelled;
              break;
            }

            if (shouldStopAfterTools) {
              await this.finalizePluginSetupReminder(
                pluginSetupReminder || pendingPluginSetupReminder,
                false
              );
              pendingPluginSetupReminder = '';
              if (specHandoffPayload) {
                this._pendingSpecHandoff = specHandoffPayload;
              }
              progressOutcome = AgentPhaseOutcome.Success;
              this.turnExit.ending = AgentTurnEnding.StopAfterTools;
              break;
            }

            const proactiveSwap = droidCoreOverageSnapshotSettled
              ? await routeExhaustedTurnToDroidCore({
                  sessionId,
                  sessionService,
                  snapshot: droidCoreOverageSnapshotSettled,
                  hasAttemptedSwap: hasAttemptedDroidCoreSwap,
                  persistSystem: (text, messageVisibility) =>
                    this.persistSystem(text, messageVisibility),
                })
              : { didSwap: false };
            if (proactiveSwap.didSwap) {
              hasAttemptedDroidCoreSwap = true;
              await rebuildSystemMessage();
            }

            pendingPluginSetupReminder = await this.advancePluginSetupReminder(
              pendingPluginSetupReminder,
              pluginSetupReminder
            );

            // Tools completed, set state to Thinking and continue to LLM call
            this.setState((prev) => ({
              ...prev,
              status: {
                ...prev.status,
                state: AgentStatusState.Thinking,
              },
            }));
            getSessionController().setWorkingState(
              DroidWorkingState.StreamingAssistantMessage
            );
            continue;
          }

          // Worker starts that failed since the last request take effect
          // here, before anything in this request reads the effective mode.
          sessionService.adoptReplWorkerFailures(sessionId);
          // Resolve every message, not once per turn: messages added mid-turn
          // can require a different model. The cached classification makes
          // this a cheap no-op unless a change is needed.
          startMessagePreparation(sessionId);
          await sessionService.primeForMessage(
            this.buildRouterPrimeInput(sessionId)
          );

          // Per request, not per turn: an agent's space is attached once its
          // orchestrator has one, which may happen while the agent's turn
          // runs, and `droid space attach` or `detach` can run at any time.
          await this.syncSharedFolder(sessionId);
          const nextSystemPromptInputs = readSystemPromptInputs();
          if (staleSystemPromptInputs(nextSystemPromptInputs).length > 0) {
            await rebuildSystemMessage(nextSystemPromptInputs);
          }

          const storedRows = this.params.getRawConversationHistory();
          const previousModelSetting =
            findRequestWriter(storedRows, this.lastSummaryRef) ?? modelSetting;
          isSpecMode = getSessionService().isSpecMode();
          // Re-resolve the full model context (not just the id): a mid-turn
          // model change (router re-prime, fallback promotion) must also
          // refresh modelConfig/provider so later failures are not
          // classified against the model that was just replaced.
          ({ modelSetting, modelConfig, provider, reasoningEffort } =
            resolveTurnModelContext(sessionService));
          // Router attribution for this request and its persisted assistant
          // message: set when the active slot is router-configured, so
          // `modelSetting` is a routed pick rather than a direct user choice.
          // Read together with the model, before the awaits below, so a
          // settings change during them cannot relabel the resolved model.
          const activeModelForAttribution =
            sessionService.getDisplayActiveModel();
          const currentRouterId = isRouterModel(activeModelForAttribution)
            ? activeModelForAttribution
            : undefined;
          // The retry runs before we know it works, so it overrides the model
          // for this turn only; the session is pinned in
          // `commitRefusalRetryModel` once the turn actually succeeds. A retry
          // that also refuses therefore leaves the user's selection untouched.
          if (refusalRetry.pending) {
            modelSetting = refusalRetry.pending.modelOverride;
            modelConfig = getTuiModelConfig(modelSetting);
            provider = modelConfig.modelProvider;
            reasoningEffort =
              sessionService.resolveActiveSlotReasoningEffortForModel(
                modelSetting
              ).used;
          }
          telemetryClient.setModelId(modelSetting);
          if (
            reasoningEffortStepDown &&
            (reasoningEffortStepDown.modelId !== modelSetting ||
              reasoningEffortStepDown.selectedEffort !== reasoningEffort)
          ) {
            setReasoningEffortStepDown(undefined);
          }

          if (
            previousModelSetting &&
            modelSetting &&
            previousModelSetting !== modelSetting
          ) {
            const previousProvider =
              getTuiModelConfig(previousModelSetting).modelProvider;
            const newProvider = getTuiModelConfig(modelSetting).modelProvider;
            // Like a manual switch, the wire format decides, not the lock
            // provider: two Droid Core models can speak different wire
            // formats, and Droid Core to a custom chat-completions model keeps
            // the history as-is, with the lock following it the same way.
            const changesWireFormat = predictModelSwitchEffects(
              previousModelSetting,
              modelSetting
            ).requiresCompaction;

            if (changesWireFormat || previousProvider !== newProvider) {
              logInfo('[Agent] Provider changed during agent loop', {
                reason: changesWireFormat ? 'serialize' : 'keep-history',
                previousModelId: loggableModelRef(previousModelSetting),
                modelId: modelSetting,
                fromApiProvider: previousProvider,
                toApiProvider: newProvider,
              });

              const currentHistory = this.params.getConversationHistory();
              const { serializablePrefix } =
                splitProviderSwitchHistoryForActiveTurn(currentHistory);
              const toolExecutionMode = getEffectiveToolExecutionMode();

              if (
                changesWireFormat &&
                serializablePrefix.length > 0 &&
                !isAnchoredAtLastMessage(
                  this.lastSummaryRef,
                  serializablePrefix,
                  toolExecutionMode
                )
              ) {
                const newSummary = await serializeAndPersistForProviderSwitch(
                  sessionService,
                  {
                    sessionId,
                    messages: serializablePrefix,
                    unfilteredMessages: this.params.getRawConversationHistory(),
                    destinationModelId: modelSetting,
                    toolExecutionMode,
                  }
                );

                if (newSummary) {
                  // Treat provider-switch serialization as a valid baseline
                  // for subsequent compaction so it won't select a suffix
                  // that straddles the provider-switch boundary.
                  this.setSummaryRefs({
                    sessionId,
                    latest: newSummary,
                    latestLlm: newSummary,
                  });
                  logInfo(
                    '[Agent] Serialized conversation for provider switch',
                    {
                      tokens: newSummary.tokens,
                      adjustedIndex: newSummary.anchorIndex,
                    }
                  );
                }
              }

              if (changesWireFormat) {
                sessionService.updateLockedModelProvider(newProvider);
              } else {
                sessionService.syncLockedModelProvider({
                  fromModelId: previousModelSetting,
                  toModelId: modelSetting,
                  historySerialized: false,
                });
              }
            }
          }

          // Decided once per request for the request's own model: its system
          // message, tools and kept reminders all follow it, so a mid-turn
          // model change (refusal retry, fallback) never pairs main's pinned
          // prefix with a rebuilt half.
          const requestPinModelId =
            isSideChatSession() &&
            !finalStructuredOutputObligation &&
            sessionService.getRequestPrefixPin(
              modelSetting,
              getEffectiveToolExecutionMode()
            ) !== undefined
              ? modelSetting
              : null;
          // The turn's catalog is built at turn start, before a model switch,
          // a routed pick or a Script worker failure can change the mode this
          // request runs in. A build or an append that fails leaves the turn
          // as it was, so the next request tries again. A request replaying
          // a pinned prefix appends nothing, as at turn start: an
          // announcement would describe tools its pinned tool list does not
          // send.
          if (
            requestPinModelId === null &&
            turnCatalog !== null &&
            turnCatalog.toolExecutionMode !== getEffectiveToolExecutionMode()
          ) {
            const prepared = await this.prepareCatalogForRequestMode(
              sessionId,
              catalogTurnId
            );
            if (prepared !== null) {
              turnCatalog = prepared;
              offeredToolNames = prepared.offeredToolNames;
            }
          }
          await this.persistDeferredScriptToolReminder(sessionId);
          await sessionService.reconcileMissionCloudSync();
          await this.persistSharedFolderNotice(sessionId);
          getMissionMachineRemovalEnforcer().scheduleReconcileIfDue();
          await this.persistMissionMachinesNotice(sessionId);
          // At a compaction summary this request is the first to use, the
          // notice step above captured the Machines section again; the
          // request carries it in its system prompt.
          const machinesSystemPromptInputs = readSystemPromptInputs();
          if (
            machinesSystemPromptInputs.missionMachinesBaselineSummaryId !==
            systemPromptInputs.missionMachinesBaselineSummaryId
          ) {
            await rebuildSystemMessage(machinesSystemPromptInputs);
          }
          await this.persistWorkstreamTitleNotice(sessionId);
          // Read live mode at each request boundary, after any compaction.
          // Persist rather than re-attaching turn-start state into the request.
          await persistCurrentSpecModeReminder();
          // Turns that insert no context row (a pending-tool resume, a replayed
          // prompt) send the turn's skills announcement here, behind the rows
          // the request ends with.
          const owedSkillsAnnouncement = await planOwedSkillsAnnouncement(
            this.params.getConversationHistory(),
            requestPinModelId !== null
          );
          if (owedSkillsAnnouncement !== null) {
            await persistLlmOnlyReminder(
              this.params.updateAction,
              owedSkillsAnnouncement,
              { compactionSummaryId: this.lastSummaryRef?.id }
            );
          }
          if (pendingToolExecutionModeReminder) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              pendingToolExecutionModeReminder,
              // The user role: the instruction outlives the tool mode it
              // names, and a Script worker failure can change the mode
              // again without restating it.
              { compactionSummaryId: this.lastSummaryRef?.id }
            );
            if (persisted) pendingToolExecutionModeReminder = undefined;
          }
          await persistMissionAgentRenameReminder(sessionId, (text) =>
            persistLlmOnlyReminder(this.params.updateAction, text, {
              compactionSummaryId: this.lastSummaryRef?.id,
              // Any request of the turn can carry it, so by then the loop
              // may have another session's transcript.
              sessionId,
            })
          );
          if (
            !refusalRetry.pending &&
            sessionService.getCurrentSessionId() === sessionId
          ) {
            const displayModel = sessionService.getDisplayActiveModel();
            const modelId = isRouterModel(displayModel)
              ? displayModel
              : modelSetting;
            const history = this.params.getRawConversationHistory();
            const plan = getModelSwitchReminder(
              history,
              sessionId,
              modelId,
              getTuiModelConfig(modelId).displayName,
              () => resolveSummarySuffixStart(history, this.lastSummaryRef)
            );
            if (
              plan &&
              (!plan.reminder ||
                (await persistLlmOnlyReminder(
                  this.params.updateAction,
                  plan.reminder,
                  { compactionSummaryId: this.lastSummaryRef?.id }
                )))
            )
              plan.record(this.params.getRawConversationHistory());
          }
          let rawHistory = this.params.getConversationHistory();
          const lowDiskReminder = await getDiskAdmission().getLowReminder(
            rawHistory.slice(
              resolveSummarySuffixStart(rawHistory, this.lastSummaryRef)
            ),
            () =>
              canStartAgentsOnFreshComputer(
                sessionService.getCurrentSessionTags(),
                (toolName) => canModelCallTool(toolName, sessionId)
              )
          );
          if (lowDiskReminder) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              lowDiskReminder.text,
              {
                compactionSummaryId: this.lastSummaryRef?.id,
                messageId: lowDiskReminder.messageId,
                sessionId,
              }
            );
            if (persisted) rawHistory = this.params.getConversationHistory();
          }
          const timeLimitReminder = getTaskTimeLimitReminder(
            sessionService.getCurrentSessionTags(),
            Date.now(),
            this.lastSummaryRef?.id,
            { isFusionSidekick: () => isFusionHelperSession(sessionService) }
          );
          if (
            timeLimitReminder &&
            !sessionService.hasPersistedMessage(timeLimitReminder.messageId)
          ) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              timeLimitReminder.text,
              {
                compactionSummaryId: this.lastSummaryRef?.id,
                messageId: timeLimitReminder.messageId,
              }
            );
            if (persisted) rawHistory = this.params.getConversationHistory();
          }
          if (await persistBtwForkReminder()) {
            rawHistory = this.params.getConversationHistory();
          }
          if (await persistWorkstreamTasksReminder()) {
            rawHistory = this.params.getConversationHistory();
          }

          if (await persistWorkstreamDocsReminder()) {
            rawHistory = this.params.getConversationHistory();
          }
          if (await renewLedgerReminderAfterCompaction()) {
            rawHistory = this.params.getConversationHistory();
          }
          if (await persistSessionMembersNote()) {
            rawHistory = this.params.getConversationHistory();
          }
          const mediaHistory = rawHistory.slice(
            resolveSummarySuffixStart(rawHistory, this.lastSummaryRef)
          );
          const mediaLimitReminder = getMediaLimitReminder(mediaHistory);
          if (
            mediaLimitReminder &&
            !historyContainsReminderAfterSummary(
              rawHistory,
              mediaLimitReminder,
              this.lastSummaryRef
            )
          ) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              mediaLimitReminder,
              {
                compactionSummaryId: this.lastSummaryRef?.id,
                harnessReminder: HarnessReminder.MediaLimit,
              }
            );
            if (persisted) {
              rawHistory = this.params.getConversationHistory();
            }
          }
          const quietTurnReminder = usesClaudeProgressUpdateCadence(
            getActiveModelRegistryProvider(modelSetting, modelConfig),
            provider
          )
            ? getQuietTurnReminder(
                rawHistory.slice(
                  resolveSummarySuffixStart(rawHistory, this.lastSummaryRef)
                )
              )
            : null;
          if (
            quietTurnReminder &&
            (await persistLlmOnlyReminder(
              this.params.updateAction,
              quietTurnReminder,
              { compactionSummaryId: this.lastSummaryRef?.id }
            ))
          ) {
            rawHistory = this.params.getConversationHistory();
          }
          if (await this.persistCompactionRosterReminders(sessionId)) {
            rawHistory = this.params.getConversationHistory();
          }
          if (await this.persistUpgradeNudge(sessionId)) {
            rawHistory = this.params.getConversationHistory();
          }
          // Compaction summarizes the transcript as it stood at turn start,
          // before any summary is attached. Snapshot now, transform only
          // if context-limit recovery needs it.
          const compactionHistory = [...rawHistory];
          const turnToolContext = getTurnToolContext();
          if (turnToolContext) {
            turnToolContext.requestPrefixPinModelId = requestPinModelId;
          }
          if (
            isSideChatSession() &&
            systemMessagePinModelId !== requestPinModelId
          ) {
            systemMessage = await this.llmCore.createSystemMessage(sessionId, {
              prefixPinModelId: requestPinModelId,
            });
            systemMessagePinModelId = requestPinModelId;
          }
          // Main's re-attached reminders are synthesized per request, never
          // persisted, so a side chat replays the ones captured with its pin.
          const pinnedReattachedReminders =
            requestPinModelId === null
              ? undefined
              : sessionService.getRequestPrefixPin(
                  requestPinModelId,
                  getEffectiveToolExecutionMode()
                )?.reattachedReminders;
          const deferredToolsReminder = turnCatalog?.reminder ?? '';
          const skillsReminder = currentSkillsReminder;
          const buildReattachedReminders = (): readonly string[] =>
            pinnedReattachedReminders ?? [
              // Re-attach the stable-text reminders compaction can drop.
              // Live-state reminders (catalog deltas, MCP auth) are instead
              // re-announced append-only by turn start and the auth watcher.
              deferredToolsReminder,
              skillsReminder,
              subagentsReminderForReattach,
            ];
          const reattachedReminders = buildReattachedReminders();
          const keepHistoryReminders =
            requestPinModelId !== null &&
            pinnedReattachedReminders === undefined;
          const includeUserMessageIds = isMissionV2ToolMessagingOn(
            getMissionV2SessionTagMetadata(
              sessionService.getCurrentSessionTags()
            )
          );
          const readChatThreadOf = async (
            history: readonly FactoryDroidMessage[]
          ) => {
            if (!includeUserMessageIds) return undefined;
            const threads = await getRequestChatThreads(sessionId, history);
            return (id: string) => threads.threadOf(id);
          };
          const chatThreadOf = await readChatThreadOf(rawHistory);
          const historyWithSummary = assembleRequestHistory({
            rawHistory,
            lastSummary: this.lastSummaryRef,
            reminders: reattachedReminders,
            keepHistoryReminders,
            includeUserMessageIds,
            chatThreadOf,
            mentionsMembers,
          });
          let mentionRoster = readAnnouncedMentionRoster(historyWithSummary);
          const currentModel = modelSetting;
          const cachingOptions = {
            sessionId,
            modelId: currentModel,
            ...(usesOneHourConversationCache({
              sessionTags: sessionService.getCurrentSessionTags(),
              sessionOrigin: sessionService.getCurrentSessionOrigin(),
              decompSessionType: sessionService.getDecompSessionType(),
              modelId: currentModel,
            }) && { oneHourConversationCache: true }),
          };
          let cachedHistory: FactoryDroidMessageWithCaching[] =
            this.llmCore.prepareMessagesWithCaching(
              historyWithSummary,
              cachingOptions
            );
          const providerRouting = {
            apiProviderLock:
              sessionService.getCurrentSessionId() === sessionId
                ? (sessionService.getLockedApiProvider() ?? undefined)
                : undefined,
          };
          // Request-only messages are never stored. Keep them beyond every
          // cache boundary and retain the same suffix on in-place retries.
          const requestOnlyMessages = [...structuredOutputMessages];
          const requestHistory =
            requestOnlyMessages.length > 0
              ? [...cachedHistory, ...requestOnlyMessages]
              : cachedHistory;

          // Snapshot loop-mutable variables so the closure below is safe.
          const currentCreditToken = refusalRetry.pending?.creditToken;
          const currentSpecMode = isSpecMode;
          // sendMessage sends a changed effort as an in-band effort plan on a
          // model with `supportsMidConversationEffortChanges`, and in the
          // top-level effort field on any other model. On Opus 5.5, which
          // lacks the flag, the request after a top-level change still reads
          // the cached prefix.
          const sentStepDownLevels = reasoningEffortStepDown?.levels ?? 0;
          let currentReasoningEffort = lowerReasoningEffortForModel(
            currentModel,
            reasoningEffort,
            sentStepDownLevels
          );
          // A provider's wire translation of this level (Off sent as Low) is
          // not a level to request: the organization's rule could refuse the
          // wire level and step it up. Sends and the reuse snapshot keep the
          // requested level and let the provider translate it again.
          const requestedReasoningEffort = currentReasoningEffort;
          // A refusal retry runs the slot's saved level on its own model.
          const readPolicyStepDown = refusalRetry.pending
            ? () =>
                sessionService.resolveActiveSlotReasoningEffortForModel(
                  currentModel
                )
            : () => sessionService.getActiveResolvedReasoningEffort();
          const currentOutputFormat =
            finalStructuredOutputObligation?.outputFormat;
          // Same resolver and inputs the send below uses, so the snapshot's
          // tools (deferred catalog included) match the request byte-for-byte.
          const resolvedTools = await this.llmCore.getAllTools(
            sessionId,
            currentOutputFormat,
            isSideChatSession()
              ? { prefixPinModelId: requestPinModelId }
              : undefined
          );
          // What this request shows the model: the reminder's names plus the
          // tools its array exposes. A tool that joined the registry between
          // them is in the request's recorded catalog but, unless loaded, in
          // neither of these, so its settlement still earns a follow-up.
          offeredToolNames = offeredToolNamesOfRequest(
            offeredToolNames,
            resolvedTools
          );
          const allTools = resolvedTools.tools;
          const currentSystemMessage: TextBlock[] = currentOutputFormat
            ? [
                ...systemMessage,
                {
                  type: MessageContentBlockType.Text,
                  text: buildFinalMessageStructuredOutputInstruction(
                    currentOutputFormat
                  ),
                },
              ]
            : systemMessage;

          // Capture the exact prefix about to be sent (system + tools +
          // cache-annotated history) for the current model, so a fire-and-forget
          // LocalSignals pass at the compaction trigger can reuse this warm
          // prompt-cache prefix (a cheap cache READ) instead of re-creating a
          // fresh classifier transcript. Read-only: LocalSignals runs on its own
          // isolated one-shot client, so consuming this snapshot never mutates
          // the chat's history, tools, or prompt-cache monitor.
          // An in-place retry (signature or context-limit recovery) re-captures
          // it, replacing the prefix the provider rejected.
          releaseIdlePromptCachePrefix(sessionId);
          let chatPrefixSnapshot: SideChatPrefixSnapshot = {
            sessionId,
            modelId: currentModel,
            isSpecMode: currentSpecMode,
            reasoningEffort: requestedReasoningEffort,
            sessionOrigin: sessionService.getCurrentSessionOrigin(),
            sessionTags: sessionService.getCurrentSessionTags(),
            decompSessionType: sessionService.getDecompSessionType(),
            systemMessage: currentSystemMessage,
            hasOutputFormat: currentOutputFormat !== undefined,
            toolExecutionMode: getEffectiveToolExecutionMode(),
            preparedHistory: cachedHistory,
            providerRouting,
            promptCacheSessionId:
              sessionService.getPromptCacheSessionId(sessionId) ?? sessionId,
            tools: resolvedTools,
            // The citable id universe is the raw conversation history (what the
            // one-shot path serializes and the triggers pass as their window);
            // injected reminders/summary in cachedHistory are excluded so the
            // reuse legend never offers a non-session id to cite.
            citableMessageIds: new Set(rawHistory.map((entry) => entry.id)),
            reattachedReminders,
            capturedAt: Date.now(),
          };
          setChatPrefixSnapshot(chatPrefixSnapshot);
          const updateChatPrefixSnapshot = (apiProviderLock?: ApiProvider) => {
            chatPrefixSnapshot = {
              ...chatPrefixSnapshot,
              preparedHistory: cachedHistory,
              providerRouting: apiProviderLock
                ? { apiProviderLock }
                : chatPrefixSnapshot.providerRouting,
            };
            setChatPrefixSnapshot(chatPrefixSnapshot);
          };

          // Helper to create a doSend with the shared params for this iteration,
          // varying only the conversation history and which attempt of the
          // iteration the call is.
          let advertisedMcpTools: AdvertisedMcpTools = new Map();
          const makeDoSend = ({
            history,
            attempt = 1,
          }: {
            history: FactoryDroidMessageWithCaching[];
            attempt?: number;
          }) => {
            if (attempt > 1) {
              chatPrefixSnapshot = {
                ...chatPrefixSnapshot,
                capturedAt: Date.now(),
              };
              updateChatPrefixSnapshot();
            }
            const sendHistory =
              requestOnlyMessages.length > 0
                ? [...history, ...requestOnlyMessages]
                : history;
            const send = createDoSendFunction({
              fallbackCreditToken: currentCreditToken,
              conversationHistory: sendHistory,
              systemMessage: currentSystemMessage,
              sessionId,
              sendMessage: this.llmCore.sendMessage,
              setState: this.setState.bind(this),
              setWorkingState: (state) =>
                getSessionController().setWorkingState(state),
              startAssistantMessage: this.params.startAssistantMessage,
              appendAssistantText: this.params.appendAssistantText,
              updateToolCallInput: this.params.updateToolCallInput,
              appendThinkingDelta: this.params.appendThinkingDelta,
              markThinkingComplete: this.params.markThinkingComplete,
              markTextComplete: this.params.markTextComplete,
              finalizeAssistantMessage: this.params.finalizeAssistantMessage,
              finalizeContentBlocks: this.params.finalizeContentBlocks,
              addToolCall: this.params.addToolCall,
              addReasoningBlock: this.params.addReasoningBlock,
              addChatCompletionReasoning:
                this.params.addChatCompletionReasoning,
              clearUnfinishedToolCallInvocations:
                this.params.clearUnfinishedToolCallInvocations,
              discardInFlightAssistantMessage:
                this.params.discardInFlightAssistantMessage,
              onToolCatalogResolved: (advertised) => {
                advertisedMcpTools = advertised;
              },
              onPromptCacheSessionIdResolved: (promptCacheSessionId) => {
                chatPrefixSnapshot = {
                  ...chatPrefixSnapshot,
                  promptCacheSessionId,
                };
                setChatPrefixSnapshot(chatPrefixSnapshot);
              },
              onReasoningEffortChange: (_from, to) => {
                // Only window sizing reads the wire level. A provider
                // coercion is a per-attempt wire translation, like an
                // organization step, so the saved level stays the user's.
                currentReasoningEffort = to;
              },
              modelId: currentModel,
              isSpecMode: currentSpecMode,
              reasoningEffort: requestedReasoningEffort,
              outputFormat: currentOutputFormat,
              llmAttempt: attempt,
              maxTokensOverride: capOutputTokensToModelWindow({
                modelId: currentModel,
                reasoningEffort: currentReasoningEffort,
              }),
              routerId: currentRouterId,
            });
            return {
              ...send,
              // Told as the request goes out, so a request that is never sent
              // tells nothing. The rules are read here, right before the
              // sender reads them to hold the level it is handed, so the
              // notice names the level the request runs at. A request sent
              // below the policy's level for the one it asks for (length
              // recovery lowered it) is not that step-down and tells nothing.
              doSend: async (...args: Parameters<typeof send.doSend>) => {
                const stepDown = readPolicyStepDown();
                if (
                  stepDown.modelId === currentModel &&
                  stepDown.used ===
                    resolveReasoningEffortForTurn(
                      currentModel,
                      requestedReasoningEffort
                    ).used
                ) {
                  await this.postReasoningEffortPolicyNotice(
                    sessionId,
                    stepDown
                  );
                }
                return await send.doSend(...args);
              },
            };
          };
          const sendRetry = (send: () => Promise<StreamingResult>) =>
            this.sendWithOutputDegenerationRecovery({
              send,
              currentModel,
              retryState: outputDegenerationRetryState,
            }).catch((retryErr: unknown) => {
              // A refusal here would otherwise end the run without the
              // ladder; the next iteration rethrows it into the ladder. Ahead
              // of Auto Model promotion, which treats a refusal as a model
              // failure and would skip both rungs, as on the main send path.
              if (isContentModerationError(retryErr)) {
                retryRefusal.pending = retryErr;
                return undefined;
              }
              // Post-compaction or signature-recovery retries on a managed
              // refusal fallback use the same BYOK recovery as the main send.
              const recoveredByokRefusal =
                recoverByokManagedRefusalRetry(retryErr);
              if (recoveredByokRefusal !== undefined) {
                retryRefusal.pending = recoveredByokRefusal;
                return undefined;
              }
              if (promoteAutoModelFallback(retryErr)) {
                return undefined;
              }
              if (
                !(
                  isContextLimitError(retryErr) ||
                  isRequestTooLargeError(retryErr)
                ) ||
                retryRefusal.carried ||
                retryRefusal.compactions >= MAX_CONTEXT_LIMIT_COMPACTIONS
              ) {
                throw retryErr;
              }
              retryRefusal.carried = true;
              retryRefusal.pending = retryErr;
              return undefined;
            });
          const isRequestOverWindow = (messages: FactoryDroidMessage[]) =>
            isOverModelInputWindow({
              messages,
              system: currentSystemMessage,
              tools: allTools,
              modelId: currentModel,
              reasoningEffort: currentReasoningEffort,
              turn: retryRefusal,
            });

          // Diagnostic fingerprint of exactly what is about to be sent to the
          // provider. Captured so the "agent answered an older turn" class of
          // bug can be root-caused from logs alone: it records whether the
          // latest user turn is still the tail of the outbound history and how
          // large the sent context is relative to the model's hard window.
          // Pair with `[Agent] Streaming result` (provider-reported input) to
          // tell client-side drops from server-side truncation apart.
          {
            let estimatedChars = 0;
            let lastUserMessageId: string | undefined;
            for (const m of requestHistory) {
              estimatedChars += m.openaiEncryptedContent?.length ?? 0;
              for (const block of m.content) {
                estimatedChars += estimateContentBlockChars(block);
              }
              if (m.role === MessageRole.User) {
                lastUserMessageId = m.id;
              }
            }
            let outboundMaxInputTokens: number | undefined;
            try {
              outboundMaxInputTokens = getLLMModel({
                modelId: currentModel as ModelID,
                reasoningEffort: currentReasoningEffort,
                inferenceRegion: getCachedInferenceRegion(),
              }).maxInputTokens;
            } catch {
              // Custom/unknown model not in the registry - no static limit
              outboundMaxInputTokens = undefined;
            }
            const lastMessage = requestHistory.at(-1);
            logInfo('[Agent] Outbound request prepared', {
              sessionId,
              modelId: currentModel,
              count: requestHistory.length,
              lastUserMessageId,
              lastMessageId: lastMessage?.id,
              type: lastMessage?.role,
              totalEstimatedTokens: approxTokensFromChars(estimatedChars),
              maxInputTokens: outboundMaxInputTokens,
            });
          }

          const { doSend, assistantMessageId } = makeDoSend({
            history: cachedHistory,
          });

          let assistantMessageIdForPersistence = assistantMessageId;

          let streamingResult: StreamingResult;
          // A client-side refusal retry that succeeds is served by a model
          // the router never picked, the same shape as a server-side refusal
          // fallback. Committing it pins the session, which drops the routing
          // reason, so the fact is captured before the commit.
          let servedByRefusalRetry = false;
          try {
            if (retryRefusal.pending !== undefined) {
              const refusal = retryRefusal.pending;
              retryRefusal.pending = undefined;
              throw refusal;
            }
            // A request already over the model's window goes straight to
            // context-limit recovery instead of being sent to be refused.
            // Once per overshoot, so an estimate or window that is off cannot
            // compact every request.
            if (!isRequestOverWindow(requestHistory)) {
              preSendCompactionAttempted = false;
            } else if (!preSendCompactionAttempted) {
              preSendCompactionAttempted = true;
              throw new LLMContextLengthExceededError();
            }
            const result = await this.sendWithOutputDegenerationRecovery({
              send: doSend,
              currentModel,
              retryState: outputDegenerationRetryState,
            });
            if (!result) continue;
            streamingResult = result;
          } catch (err) {
            if (isTerminalRefusal(err)) {
              isTerminalRefusalStreak = true;
            }

            // Rung 1 of the refusal ladder: resample the same model once.
            // Anthropic scores generated output, not the request alone, so an
            // identical request is an independent draw — 68% of same-model
            // retries succeed in production. Skipped once `attemptedModels`
            // is non-empty: the provider's chain already resampled this
            // content, so a further draw is poor value.
            if (
              isContentModerationError(err) &&
              !hasAttemptedRefusalResample &&
              (!(err instanceof LLMContentModerationError) ||
                (err.attemptedModels?.length ?? 0) === 0)
            ) {
              hasAttemptedRefusalResample = true;
              this.retractInFlightAssistantMessage();
              recordRefusalOutcome('resampled', modelSetting, err);
              logInfo('[Agent] Resampling refused turn on the same model', {
                modelId: modelSetting,
                refusalCategory:
                  err instanceof LLMContentModerationError
                    ? err.refusalCategory
                    : undefined,
              });
              this.setState((prev) => ({
                ...prev,
                status: { ...prev.status, state: AgentStatusState.Thinking },
              }));
              getSessionController().setWorkingState(
                DroidWorkingState.StreamingAssistantMessage
              );
              continue;
            }

            // Rung 2: a different model. Runs client-side so it also covers
            // Bedrock, Vertex and BYOK, none of which get the provider's own
            // server-side chain.
            if (isContentModerationError(err) && !hasAttemptedRefusalRetry) {
              const retryModel = resolveRefusalRetryModel({
                currentModelId: modelSetting,
                error: err,
              });
              if (retryModel) {
                hasAttemptedRefusalRetry = true;
                // Redeeming reprices the already-cached span at cache-read
                // rates; prompt caches are per-model, so without it the retry
                // pays cold cache-writes on the new model. A prefill claim is
                // not redeemed yet: it requires echoing the refused content
                // back, so the credit is skipped rather than sent with a body
                // the server would reject.
                refusalRetry.pending = {
                  modelOverride: retryModel,
                  fromModel: modelSetting,
                  fromCustomModel: Boolean(modelConfig.isCustom),
                  originalError: err,
                  creditToken:
                    err instanceof LLMContentModerationError &&
                    !err.hasPrefillClaim
                      ? err.creditToken
                      : undefined,
                };
                this.retractInFlightAssistantMessage();
                recordRefusalOutcome('retried', modelSetting, err);
                logInfo('[Agent] Retrying refused turn on another model', {
                  modelId: modelSetting,
                  fallbackModelId: retryModel,
                  refusalCategory:
                    err instanceof LLMContentModerationError
                      ? err.refusalCategory
                      : undefined,
                });
                this.setState((prev) => ({
                  ...prev,
                  status: { ...prev.status, state: AgentStatusState.Thinking },
                }));
                getSessionController().setWorkingState(
                  DroidWorkingState.StreamingAssistantMessage
                );
                continue;
              }
            }

            if (
              refusalRetry.pending?.creditToken !== undefined &&
              isFallbackCreditRejection(err)
            ) {
              logInfo('[Agent] Fallback credit rejected; retrying unpriced', {
                modelId: modelSetting,
              });
              refusalRetry.pending.creditToken = undefined;
              continue;
            }

            // Re-enter the catch with the restored BYOK model and original
            // refusal so the continuation rung can still rescue the turn,
            // falling back to throwing the original refusal if exhausted.
            const recoveredByokRefusal = recoverByokManagedRefusalRetry(err);
            if (recoveredByokRefusal !== undefined) {
              retryRefusal.pending = recoveredByokRefusal;
              continue;
            }

            const factory402Body = getFactoryDisplayable402Body(err);
            if (factory402Body !== null) {
              // Factory-displayable 402: try a transparent Droid Core
              // auto-swap, unless the refusal covers every model. Eligibility
              // (overage preference, recommended core model, eligible slot)
              // is enforced inside the util.
              let swapResult = { didSwap: false };
              if (!isDroidCoreSwapIneligible402Body(factory402Body)) {
                const droidCoreOverageSnapshot =
                  await droidCoreOverageSnapshotPromise;
                swapResult = await swapEligibleModelsToDroidCore({
                  sessionId,
                  sessionService,
                  overagePreference: droidCoreOverageSnapshot.overagePreference,
                  recommendedCoreModel:
                    droidCoreOverageSnapshot.recommendedCoreModel,
                  hasAttemptedSwap: hasAttemptedDroidCoreSwap,
                  persistSystem: (text, messageVisibility) =>
                    this.persistSystem(text, messageVisibility),
                });
              }
              if (swapResult.didSwap) {
                hasAttemptedDroidCoreSwap = true;
                // Leave `modelSetting` unchanged so the next iteration
                // hits the provider-switch path when the new core
                // model is on a different provider.
                continue;
              }
              // Unrecoverable 402: when this is a mission worker session,
              // signal the MissionRunner so it can auto-pause the mission
              // instead of treating the imminent process exit as a generic
              // failure that gets requeued and re-spawned in a tight loop.
              await signalUnrecoverable402ToMission({
                sessionService,
                reason:
                  err instanceof Error
                    ? `Unrecoverable 402: ${err.message}`
                    : 'Unrecoverable 402: usage limit reached',
              });
              throw err;
            }

            // Stripping repairs a signature error on the routed model. A
            // same-provider candidate would be sent the same blocks (history
            // is only serialized on provider changes), so rotation waits for
            // the stripped retry to fail.
            if (
              !isThinkingSignatureError(err) &&
              promoteAutoModelFallback(err)
            ) {
              continue;
            }

            // Past the ladder, one declined request should not end an
            // otherwise healthy run: tell the agent and continue on the
            // session model. The fallback never answered, so its override is
            // dropped and the user's selection is untouched.
            if (
              isContentModerationError(err) &&
              !hasContinuedPastRefusal &&
              !isTerminalRefusalStreak &&
              refusalContinuationCount < MAX_REFUSAL_CONTINUATIONS_PER_RUN
            ) {
              // Both rungs close too: a rung skipped because the provider had
              // already attempted its models must not open for the
              // continuation's own refusal.
              hasContinuedPastRefusal = true;
              refusalContinuationCount += 1;
              hasAttemptedRefusalResample = true;
              hasAttemptedRefusalRetry = true;
              refusalRetry.pending = null;
              this.retractInFlightAssistantMessage();
              if (
                await this.persistLoopNudge(
                  wrapInSystemReminder(REFUSAL_CONTINUE_REMINDER),
                  HarnessReminder.ProviderFailure
                )
              ) {
                recordRefusalOutcome('continued', modelSetting, err);
                logInfo('[Agent] Continuing past an unrecovered refusal', {
                  modelId: modelSetting,
                  refusalCategory:
                    err instanceof LLMContentModerationError
                      ? err.refusalCategory
                      : undefined,
                });
                this.persistSystem(
                  getI18n().t('errors:agent.refusalContinued'),
                  MessageVisibility.UserOnly
                );
                getSessionController().setWorkingState(
                  DroidWorkingState.StreamingAssistantMessage
                );
                continue;
              }
              if (this.turnStopRequested) {
                wasCancelled = true;
                progressOutcome = AgentPhaseOutcome.Cancelled;
                this.turnExit.ending = AgentTurnEnding.NudgeRefusedByStop;
                break;
              }
              this.turnExit.ending = AgentTurnEnding.NudgeNotSaved;
              throw err;
            }

            if (isThinkingSignatureError(err)) {
              // Recover from signature errors by stripping every signed
              // payload and retrying once.
              logWarn(
                '[Agent] Thinking signature error, stripping blocks and retrying',
                {
                  error: err instanceof Error ? err.message : 'Unknown',
                }
              );
              const recovery = this.llmCore.prepareMessagesWithCaching(
                historyWithSummary,
                {
                  ...cachingOptions,
                  signatureRecovery: true,
                  returnMetadata: true,
                }
              );
              cachedHistory = recovery.messages;
              const newSummary =
                recovery.strippedCount > 0
                  ? await persistSignatureRecoveryBoundary(sessionService, {
                      sessionId,
                      rawHistory,
                      fullHistory: this.params.getRawConversationHistory(),
                      cleanedHistoryWithSummary: stripMessageAttributionHeaders(
                        recovery.sourceMessages,
                        { includeUserMessageIds, chatThreadOf }
                      ),
                      lastStrippedMessageIndex:
                        recovery.lastStrippedMessageIndex,
                      lastSummary: this.lastSummaryRef,
                    })
                  : undefined;
              if (newSummary) {
                this.setSummaryRefs({
                  sessionId,
                  latest: newSummary,
                  latestLlm: newSummary,
                });
              }

              const { doSend: retryDoSend, assistantMessageId: retryMsgId } =
                makeDoSend({
                  history: cachedHistory,
                  attempt: 2,
                });
              assistantMessageIdForPersistence = retryMsgId;
              // This retry replaces a rebuilt request, and `sendRetry` counts
              // its own size refusal.
              retryRefusal.handedOff = false;
              const retryResult = await sendRetry(retryDoSend);
              if (!retryResult) continue;
              streamingResult = retryResult;

              logInfo('[Agent] Recovered from thinking signature error', {
                count: recovery.strippedCount,
              });
            } else if (
              !isContextLimitError(err) &&
              !isRequestTooLargeError(err) &&
              !claimOpaqueContextOverflowRetry(err, retryRefusal)
            ) {
              throw err;
            } else {
              // A size refusal takes the same recovery as a token overflow:
              // each compaction can summarize away large retained content,
              // and `retryRefusal.carried` caps the in-place refusal chain at
              // two compactions.
              if (retryRefusal.handedOff) {
                retryRefusal.handedOff = false;
                if (retryRefusal.carried) throw err;
                retryRefusal.carried = true;
              }
              if (retryRefusal.compactions >= MAX_CONTEXT_LIMIT_COMPACTIONS) {
                throw err;
              }
              retryRefusal.compactions += 1;
              const lastCompaction =
                retryRefusal.carried ||
                retryRefusal.compactions === MAX_CONTEXT_LIMIT_COMPACTIONS;
              const contextLimitFallbackModelId =
                getContextLimitCompactionFallbackModel(currentModel);
              if (contextLimitFallbackModelId) {
                logInfo(
                  '[Compaction] Context-limit compaction will retry with Droid Core fallback model if needed',
                  { modelId: contextLimitFallbackModelId }
                );
              }

              updateChatPrefixSnapshot();
              const { newSummaryText } = await runCompaction(
                CompactionReason.ContextLimit,
                {
                  conversationHistory: applyOutputTransforms(compactionHistory),
                  unfilteredMessages: this.params.getRawConversationHistory(),
                  systemMessage,
                  allTools,
                  sessionId,
                  ...(contextLimitFallbackModelId
                    ? { contextLimitFallbackModelId }
                    : {}),
                  // A refusal of this compaction's retry ends the turn.
                  summarizePromptInput: lastCompaction,
                }
              );
              // Without a new summary the retry would resend the same
              // over-window request.
              if (!newSummaryText) {
                const error = isRequestTooLargeError(err)
                  ? new LLMRequestTooLargeError({ cause: err })
                  : new LLMContextLengthExceededError({ cause: err });
                failedCompaction = {
                  error,
                  isCustom: !!modelConfig.isCustom,
                  reason: CompactionReason.ContextLimit,
                };
                throw error;
              }
              // Each `continue` below sends the retry from the loop head; an
              // orchestrator takes it after every compaction, which captures
              // its Machines section again.
              retryRefusal.handedOff = true;

              // The retry sends before the loop's per-iteration prime, so
              // re-prime here: compaction dropped the routed pick and the
              // retry must not dispatch on the unprimed fallback.
              await sessionService.primeForMessage(
                this.buildRouterPrimeInput(sessionId)
              );
              if (sessionService.isSpecMode() !== currentSpecMode) {
                continue;
              }

              // Everything captured for this iteration (`currentModel`, the
              // system prompt, `makeDoSend`) belongs to the pre-compaction
              // state. When compaction changed a system prompt input
              // (re-classification landed on a different model), hand the retry
              // to the next iteration: the loop head is the only owner of the
              // system-prompt refresh, model re-resolution and
              // provider-switch serialization, and the compacted transcript
              // is already on `lastSummaryRef`. A failed re-prime leaves no
              // routed pick and keeps the in-place retry on the current one.
              this.syncMissionMachinesPromptBaseline(sessionId);
              const postCompactionInputs = readSystemPromptInputs();
              const staleInputs = staleSystemPromptInputs({
                ...postCompactionInputs,
                routerModelId:
                  postCompactionInputs.routerModelId ??
                  systemPromptInputs.routerModelId,
              });
              if (staleInputs.length > 0) {
                logInfo(
                  '[Agent] System prompt inputs changed during context-limit compaction; rebuilding the retry',
                  {
                    sessionId,
                    keys: staleInputs,
                    previousModelId: loggableModelRef(
                      systemPromptInputs.routerModelId
                    ),
                    modelId: loggableModelRef(
                      postCompactionInputs.routerModelId
                    ),
                  }
                );
                continue;
              }
              // Compaction can also release a refusal pin, moving the session
              // back to the model the pin replaced; rebuild the same way.
              const nextModel =
                refusalRetry.pending?.modelOverride ??
                resolveTurnModelContext(sessionService).modelSetting;
              if (nextModel !== currentModel) {
                logInfo(
                  '[Agent] Model changed during context-limit compaction; rebuilding the retry on it',
                  {
                    sessionId,
                    previousModelId: currentModel,
                    modelId: nextModel,
                  }
                );
                continue;
              }

              // Re-read the transcript rather than reusing the returned
              // array: the new summary's collapse lands on the transcript,
              // so the array still holds blocks the next request drops.
              await this.persistDeferredScriptToolReminder(sessionId);
              getMissionMachineRemovalEnforcer().scheduleReconcileIfDue();
              await this.persistMissionMachinesNotice(sessionId);
              await this.persistWorkstreamTitleNotice(sessionId);
              await persistCurrentSpecModeReminder();
              // The retry is the first request that uses the compaction this
              // recovery just committed, and it assembles in place rather
              // than re-entering the per-request reminder block above.
              await this.persistCompactionRosterReminders(sessionId);
              await persistBtwForkReminder();
              await persistWorkstreamTasksReminder();
              await persistWorkstreamDocsReminder();
              await renewLedgerReminderAfterCompaction();
              await persistSessionMembersNote();
              await this.persistUpgradeNudge(sessionId);
              const retryRawHistory = this.params.getConversationHistory();
              const retryHistory = assembleRequestHistory({
                rawHistory: retryRawHistory,
                lastSummary: this.lastSummaryRef,
                reminders: buildReattachedReminders(),
                keepHistoryReminders,
                includeUserMessageIds,
                chatThreadOf: await readChatThreadOf(retryRawHistory),
                mentionsMembers,
              });
              mentionRoster = readAnnouncedMentionRoster(retryHistory);
              cachedHistory = this.llmCore.prepareMessagesWithCaching(
                retryHistory,
                cachingOptions
              );
              // The retry is sent without the check above. One that fits ends
              // this overshoot, so a later request that outgrows the window
              // is compacted before it is sent.
              preSendCompactionAttempted = isRequestOverWindow([
                ...cachedHistory,
                ...requestOnlyMessages,
              ]);
              const { doSend: retryDoSend, assistantMessageId: retryMsgId } =
                makeDoSend({
                  history: cachedHistory,
                  attempt: 2,
                });
              assistantMessageIdForPersistence = retryMsgId;
              retryRefusal.handedOff = false;
              const retryResult = await sendRetry(retryDoSend);
              if (!retryResult) continue;
              streamingResult = retryResult;
            }
          }
          retryRefusal.carried = false;
          retryRefusal.handedOff = false;
          retryRefusal.compactions = 0;
          hasAttemptedRefusalResample = false;
          hasAttemptedRefusalRetry = false;
          hasContinuedPastRefusal = false;
          isTerminalRefusalStreak = false;

          const usageInputTokens = streamingResult.usage?.inputTokens ?? 0;
          const usageCacheReadInputTokens =
            streamingResult.usage?.cacheReadInputTokens ?? 0;
          const usageCacheCreationInputTokens =
            streamingResult.usage?.cacheCreationInputTokens ?? 0;
          logInfo('[Agent] Streaming result', {
            count: usageInputTokens,
            // Explicit, unambiguous token accounting so server-side input
            // truncation is detectable from logs: `totalInputTokens` (what the
            // provider actually processed) can be compared against the
            // `totalEstimatedTokens` we logged in "Outbound request prepared".
            inputTokens: usageInputTokens,
            cacheReadInputTokens: usageCacheReadInputTokens,
            totalInputTokens:
              usageInputTokens +
              usageCacheCreationInputTokens +
              usageCacheReadInputTokens,
            reasoningTokens: streamingResult.usage?.thinkingTokens ?? 0,
            outputTokens: streamingResult.usage?.outputTokens ?? 0,
            reason: streamingResult.stopReason,
            hasReasoningContent:
              !!streamingResult.openaiEncryptedContent &&
              streamingResult.openaiEncryptedContent?.length > 0,
            type: streamingResult.streamDiagnostics?.streamLastEventType,
            streamTerminalToEndMs: streamingResult.streamDiagnostics
              ?.streamSawTerminalEvent
              ? streamingResult.streamDiagnostics.streamLastEventToEndMs
              : undefined,
            upstreamRequestId: streamingResult.upstreamRequestId,
            upstreamResponseId: streamingResult.upstreamResponseId,
            cachedTokensWritten: usageCacheCreationInputTokens,
            attempt: streamingResult.streamAttemptCount,
          });

          if (streamingResult.wasAborted) {
            wasCancelled = true;
            progressOutcome = AgentPhaseOutcome.Cancelled;
            this.turnExit.ending = AgentTurnEnding.Cancelled;
            break;
          }

          // Every accepted response passes here, whether the main send or a
          // recovery retry produced it, and a cancelled one has already left.
          if (refusalRetry.pending) {
            servedByRefusalRetry = true;
            this.commitRefusalRetryModel({
              fromModel: refusalRetry.pending.fromModel,
              toModel: refusalRetry.pending.modelOverride,
            });
            refusalRetry.pending = null;
          }

          if (streamingResult.usedApiProvider) {
            updateChatPrefixSnapshot(streamingResult.usedApiProvider);
          }

          const hasModelToolUse = streamingResult.toolUses.length > 0;
          const structuredOutputResult =
            finalStructuredOutputObligation && !hasModelToolUse
              ? validateStructuredOutputText(
                  streamingResult.content.trim(),
                  finalStructuredOutputObligation.outputFormat
                )
              : undefined;

          if (structuredOutputResult && !structuredOutputResult.ok) {
            if (
              structuredOutputResult.code !==
                StructuredOutputErrorCode.InvalidSchema &&
              finalStructuredOutputObligation?.requestCorrection()
            ) {
              structuredOutputMessages.push(
                buildStructuredOutputRetryMessage({
                  candidate: streamingResult.content,
                  errorMessage: structuredOutputResult.message,
                  outputFormat: finalStructuredOutputObligation.outputFormat,
                })
              );
              this.setState((prev) => ({
                ...prev,
                status: {
                  ...prev.status,
                  state: AgentStatusState.Thinking,
                },
              }));
              getSessionController().setWorkingState(
                DroidWorkingState.StreamingAssistantMessage
              );
              continue;
            }

            throw new StructuredOutputError(structuredOutputResult);
          }

          const toolUsesForPersistence = streamingResult.toolUses;

          const totalTokensForUsage = computeLastCallCompactionTokens({
            // Prompt tokens written to the cache still occupy the context.
            inputTokens: usageInputTokens + usageCacheCreationInputTokens,
            outputTokens: streamingResult.usage?.outputTokens ?? 0,
            cacheReadTokens: usageCacheReadInputTokens,
          });
          this.setState((prev) => ({
            ...prev,
            status: {
              ...prev.status,
              lastTokenUsage: totalTokensForUsage,
            },
          }));

          const assistantContent: ContentBlock[] = structuredOutputResult?.ok
            ? [
                {
                  type: MessageContentBlockType.Text,
                  text: JSON.stringify(structuredOutputResult?.value),
                },
              ]
            : streamingResult.contentBlocks &&
                streamingResult.contentBlocks.length > 0
              ? convertStreamingBlocksToContentBlocks(
                  streamingResult.contentBlocks,
                  toolUsesForPersistence
                )
              : buildFallbackContentBlocks(
                  { ...streamingResult, toolUses: toolUsesForPersistence },
                  provider
                );

          // The Factory proxy withholds an enterprise org's managed token
          // counts, zeroing them and adding credits plus a context percent, so
          // compaction sizes the context from that percent and a local
          // estimate instead. The size is never shown to the user as a count.
          const usageWithheld =
            streamingResult.usage?.factoryCredits !== undefined;
          const compactionTokens = usageWithheld
            ? computeWithheldContextTokens({
                contextPercent: streamingResult.factoryContextPercent,
                maxInputTokens: getSettingsService().getModelInputWindow({
                  modelId: currentModel,
                  reasoningEffort: currentReasoningEffort,
                }).maxInputTokens,
                promptEstimate: estimateRequestInputTokens({
                  messages: [...cachedHistory, ...requestOnlyMessages],
                  system: currentSystemMessage,
                  tools: allTools,
                }),
                responseEstimate: estimateRequestInputTokens({
                  messages: [{ content: assistantContent }],
                  system: [],
                  tools: [],
                }),
              })
            : totalTokensForUsage;
          if (usageWithheld) {
            getSessionService().setWithheldLastCallContextTokens(
              compactionTokens
            );
          }
          if (assistantContent.length > 0) {
            if (streamingResult.thinkingContent) {
              logInfo(
                '[Agent] Persisting assistant message with thinking block'
              );
            }

            // The accepted send finalized its live row with the model that
            // served the turn and its effort. The transcript row copies them,
            // so a resumed session plans its requests as the running one does.
            const served = this.params
              .getRawConversationHistory()
              .findLast(({ id }) => id === assistantMessageIdForPersistence);
            const servedModelId = served?.modelId;

            // The members this request showed Droid that the reply's text
            // links to; structured output is data, not prose, and mentions
            // nobody.
            const replyMentions =
              mentionRoster && !structuredOutputResult?.ok
                ? commitAgentMentions(assistantContent, mentionRoster)
                : undefined;
            const assistantMessage: FactoryDroidMessage = {
              id: assistantMessageIdForPersistence,
              role: MessageRole.Assistant,
              content: assistantContent,
              ...(replyMentions && { mentions: replyMentions }),
              createdAt: Date.now(),
              updatedAt: Date.now(),
              modelId: servedModelId,
              ...(streamingResult.usedApiProvider && {
                apiProvider: streamingResult.usedApiProvider,
              }),
              ...(currentRouterId ? { routerId: currentRouterId } : {}),
              reasoningEffort: served?.reasoningEffort,
              ...(streamingResult.geminiNativeContent && {
                geminiNativeContent: streamingResult.geminiNativeContent,
              }),
              ...(userMessageSource ? { userMessageSource } : {}),
              ...(streamingResult.openaiEncryptedContent && {
                openaiEncryptedContent: streamingResult.openaiEncryptedContent,
              }),
              ...(streamingResult.openaiReasoningId && {
                openaiReasoningId: streamingResult.openaiReasoningId,
              }),
              ...(streamingResult.openaiReasoningSummary && {
                openaiReasoningSummary: streamingResult.openaiReasoningSummary,
              }),
              ...(streamingResult.chatCompletionReasoningField && {
                chatCompletionReasoningField:
                  streamingResult.chatCompletionReasoningField,
              }),
              ...(streamingResult.chatCompletionReasoningContent && {
                chatCompletionReasoningContent:
                  streamingResult.chatCompletionReasoningContent,
              }),
              ...(streamingResult.openaiMessageId && {
                openaiMessageId: streamingResult.openaiMessageId,
              }),
              ...(streamingResult.openaiPhase !== undefined && {
                openaiPhase: streamingResult.openaiPhase,
              }),
            };

            if (streamingResult.openaiMessageId) {
              logInfo(
                '[Agent] Including openai message id in persisted message'
              );
            }

            const assistantParentId =
              sessionService.getParentMessageId() ?? undefined;

            const assistantCallbackPayload = {
              message: {
                ...assistantMessage,
                parentId: assistantParentId,
              },
              sessionId,
              parentId: assistantParentId,
            } as const;

            agentEventBus.emit(
              AgentEvent.AssistantMessage,
              assistantCallbackPayload
            );

            // Completion evidence and tool side effects must never become
            // durable before the assistant message that produced them.
            this.appendingResponseId = assistantMessageIdForPersistence;
            try {
              const appended = await this.appendTurnRecord(assistantMessage);
              // Only a reply the transcript committed mentions anyone, so a
              // dropped save leaves no chip and no notice for a mention that
              // was not stored.
              if (replyMentions && appended.appended) {
                const { committedMessage } = appended;
                // A session loaded while it runs serves the live row, so it
                // takes the committed row's mentions.
                this.params.updateAction({
                  type: 'SET_MESSAGE_MENTIONS',
                  id: committedMessage.id,
                  mentions: replyMentions,
                });
                void notifyAgentMessageMentions({
                  sessionId: appended.sessionId,
                  message: { ...committedMessage, mentions: replyMentions },
                  cloudSyncConsent: appended.cloudSyncConsent,
                });
              }
            } finally {
              this.appendingResponseId = null;
            }
            chatPrefixSnapshot = {
              ...chatPrefixSnapshot,
              reply: assistantMessage,
            };
            setChatPrefixSnapshot(chatPrefixSnapshot);

            // Routed messages alone carry a reason; the persisted message is
            // the other half of the record, so this follows the append.
            if (currentRouterId && servedModelId) {
              CustomerMetrics.recordRouterReason({
                servedModelId,
                pickReason:
                  sessionService.getEffectiveFactoryRouterModel()?.reason,
                servedByFallbackModel:
                  servedModelId !== currentModel || servedByRefusalRetry,
              });
            }

            if (structuredOutputResult?.ok) {
              agentEventBus.emit(AgentEvent.ProjectNotification, {
                notification: {
                  type: SessionNotificationType.STRUCTURED_OUTPUT,
                  messageId: assistantMessage.id,
                  structuredOutput: structuredOutputResult.value,
                },
              });
            }
          } else if (
            streamingResult.contentBlocks?.some(
              (block) => block.type === StreamingContentBlockType.Fallback
            )
          ) {
            // Clients already rendered the declined model's draft, and no
            // persisted message will replace it.
            agentEventBus.emit(AgentEvent.AssistantMessageRetracted, {
              messageId: assistantMessageIdForPersistence,
              sessionId,
            });
          }

          // A completed response is the proof that a request went out at
          // `sentStepDownLevels`, so a pending step is announced here: after
          // the message produced at the lowered effort, ahead of its tool
          // results, and before the decision below can record the next step.
          if (
            reasoningEffortStepDown &&
            sentStepDownLevels > reasoningEffortStepDown.announcedLevels
          ) {
            this.persistSystem(
              getI18n().t('errors:agent.reasoningEffortLowered', {
                from: lowerReasoningEffortForModel(
                  currentModel,
                  reasoningEffort,
                  reasoningEffortStepDown.announcedLevels
                ),
                to: lowerReasoningEffortForModel(
                  currentModel,
                  reasoningEffort,
                  sentStepDownLevels
                ),
                selected: reasoningEffort,
              }),
              MessageVisibility.UserOnly
            );
            setReasoningEffortStepDown({
              ...reasoningEffortStepDown,
              announcedLevels: sentStepDownLevels,
            });
          }

          const hasToolUse = toolUsesForPersistence.length > 0;

          // This response ends the follow-up a settled catalog earned, if one
          // is pending. It is sampled once the model's use of the tools that
          // request added is known, which for a tool call means after the
          // calls ran: ToolSearch loads a deferred tool only then.
          const catalogFollowUpEnding = catalogFollowUp;
          catalogFollowUp = null;
          const catalogFollowUpAdded =
            catalogFollowUpEnding === null
              ? null
              : {
                  added: addedToolNames(
                    offeredToolNames,
                    catalogFollowUpEnding.offeredBefore
                  ),
                  loadedBefore: this.namesOfLoadedDeferredTools(sessionId),
                };
          const endCatalogFollowUp =
            (): LateToolCatalogFollowUpOutcome | null => {
              if (
                catalogFollowUpEnding === null ||
                catalogFollowUpAdded === null
              ) {
                return null;
              }
              const outcome = lateToolCatalogFollowUpOutcome({
                ...catalogFollowUpAdded,
                called: toolUsesForPersistence.map((toolUse) => toolUse.name),
                loaded: this.namesOfLoadedDeferredTools(sessionId),
                hasText: streamingResult.content.trim().length > 0,
              });
              recordLateToolCatalogFollowUp(
                catalogFollowUpEnding.earnedBy,
                outcome
              );
              return outcome;
            };
          const catalogFollowUpOutcome = hasToolUse
            ? null
            : endCatalogFollowUp();

          let toolWasCancelled = false;
          let toolResultSignature: string | null = null;

          if (hasToolUse) {
            // A stop during the assistant append had nothing in flight to
            // abort: its sweep settled these calls live only (on either side
            // of the commit) or has not reached them yet. The owner is durable
            // now, so the record follows it and the batch never starts.
            if (this.turnStopRequested) {
              const stillPending = new Set(this.params.getPendingToolIds());
              const error = stoppedToolResultText(this.turnStopCause);
              const settlementId =
                this.params.getLastToolMessageId() || generateUUID();
              const toolIds = toolUsesForPersistence.map((t) => t.id);
              for (const toolId of toolIds) {
                if (!stillPending.has(toolId)) continue;
                this.wrappedSetToolError(
                  toolId,
                  error,
                  toolResultErrorMessage(error),
                  undefined,
                  settlementId
                );
              }
              persistUnrunToolSettlementsInBackground({
                toolIds,
                error,
                messageId: settlementId,
              });
              this.params.updateAction({
                type: 'APPEND_TO_TOOL_RESULTS',
                content: requestInterruptedText(this.turnStopCause),
              });
              wasCancelled = true;
              progressOutcome = AgentPhaseOutcome.Cancelled;
              break;
            }

            const {
              wasCancelled: toolExecCancelled,
              shouldStopAfterTools,
              specHandoffPayload,
              toolResultSignature: executedToolResultSignature,
              pluginSetupReminder,
            } = await this.executeToolsAndPersist(
              toolUsesForPersistence,
              assistantMessageIdForPersistence,
              sessionId,
              { advertisedMcpTools }
            );
            endCatalogFollowUp();

            toolWasCancelled = toolExecCancelled;
            toolResultSignature = executedToolResultSignature;

            if (toolWasCancelled) {
              await this.finalizePluginSetupReminder(
                pluginSetupReminder || pendingPluginSetupReminder,
                false
              );
              pendingPluginSetupReminder = '';
              // Absent a stop, one-shot exec cancels only forbidden tools.
              if (
                !this.turnStopRequested &&
                getDroidRuntimeService().isNonInteractiveCLIMode()
              ) {
                this._endedEarlyForInsufficientPermission = true;
                const finalMsg = getI18n().t(
                  'common:execMode.insufficientPermission',
                  { guidance: this.toolExecutor.getExecModeGuidance() }
                );
                this.params.addMessage(MessageRole.Assistant, finalMsg);
                const finalMessage: FactoryDroidMessage = {
                  id: generateUUID(),
                  role: MessageRole.Assistant,
                  content: [
                    {
                      type: MessageContentBlockType.Text,
                      text: finalMsg,
                    },
                  ],
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                  ...(userMessageSource ? { userMessageSource } : {}),
                };

                const finalParentId =
                  sessionService.getParentMessageId() ?? undefined;

                const finalAssistantPayload = {
                  message: {
                    ...finalMessage,
                    parentId: finalParentId,
                  },
                  sessionId,
                  parentId: finalParentId,
                } as const;

                agentEventBus.emit(
                  AgentEvent.AssistantMessage,
                  finalAssistantPayload
                );

                await this.appendTurnRecord(finalMessage);
              }
              progressOutcome = AgentPhaseOutcome.Cancelled;
              this.turnExit.ending = AgentTurnEnding.ToolCancelled;
              break;
            }

            if (shouldStopAfterTools) {
              await this.finalizePluginSetupReminder(
                pluginSetupReminder || pendingPluginSetupReminder,
                false
              );
              pendingPluginSetupReminder = '';
              if (specHandoffPayload) {
                this._pendingSpecHandoff = specHandoffPayload;
              }
              progressOutcome = AgentPhaseOutcome.Success;
              this.turnExit.ending = AgentTurnEnding.StopAfterTools;
              break;
            }

            pendingPluginSetupReminder = streamingResult.content.trim()
              ? pluginSetupReminder || pendingPluginSetupReminder
              : await this.advancePluginSetupReminder(
                  pendingPluginSetupReminder,
                  pluginSetupReminder
                );
          }

          // Compaction threshold check
          if (!toolWasCancelled) {
            const autoCompression =
              getSessionService().getCompactionThresholdCheckEnabled();
            const inferenceRegion = getCachedInferenceRegion();
            const compactionTokenLimit =
              getSettingsService().getCompactionTokenLimitForModel(
                modelSetting,
                inferenceRegion
              );
            let modelMaxInputTokens: number | undefined;
            try {
              modelMaxInputTokens = getLLMModel({
                modelId: modelSetting as ModelID,
                reasoningEffort: currentReasoningEffort,
                inferenceRegion,
              }).maxInputTokens;
            } catch {
              // Custom/unknown model not in the registry - no static limit
              modelMaxInputTokens = undefined;
            }
            // Always-on record of the auto-compaction decision inputs. Surfaces
            // the failure mode where a user-raised compaction limit is clamped
            // to the model's hard window (limit === maxInputTokens), so
            // threshold compaction can never fire and the session runs
            // permanently at the context ceiling.
            logInfo('[Compaction] Threshold check', {
              sessionId,
              modelId: modelSetting,
              tokens: totalTokensForUsage,
              ...(usageWithheld && { reason: 'usage_withheld' }),
              limit: compactionTokenLimit,
              maxInputTokens: modelMaxInputTokens,
              state: compactionTokens > compactionTokenLimit ? 'over' : 'under',
            });
            const contextUsage = {
              tokens: compactionTokens,
              limit: compactionTokenLimit,
            };
            if (compressTriggerFromEnv() === CompressTrigger.Model) {
              recordContextUsage(
                sessionId,
                contextUsage,
                transcriptMayHoldLlmSummary
              );
            }
            const boundary = planCompressionBoundary({
              sessionId,
              modelId: modelSetting,
              usage: contextUsage,
              autoCompression,
              // The meter states the size as a token count, which a withheld
              // call must not reveal.
              meterEnabled: isContextMeterEnabled() && !usageWithheld,
            });
            if (boundary.trigger !== undefined) {
              const trigger = boundary.trigger;
              logInfo('[Compaction] Triggered', {
                tokens: totalTokensForUsage,
                reason: trigger,
              });
              const freshTransformedHistory = applyOutputTransforms(
                this.params.getConversationHistory(),
                {
                  preserveTrailingAssistantMessages:
                    modelConfig.compactThroughLatestSignedThinking === true,
                }
              );

              // A boundary compaction is proactive: the threshold fires at
              // Droid's soft limit, before the provider's hard context limit.
              // A failure here must not crash the turn: doing so emits an
              // agent error that, for an autonomous or Mission Control worker,
              // triggers a retry that resumes the still-over-threshold
              // session, re-enters the same failing compaction, and crashes
              // again — an unbounded loop that resends the full context each
              // cycle and burns credits (CL-291). On failure the turn stays
              // alive, and for a due threshold the suppression stored after
              // the attempt keeps the next over-limit boundary from repeating
              // it. A compaction that a stop aborted rethrows before that and
              // stores nothing.
              const summaryIdBefore = this.summaryRefs.latestLlm?.id;
              try {
                await runCompaction(trigger, {
                  conversationHistory: freshTransformedHistory,
                  unfilteredMessages: this.params.getRawConversationHistory(),
                  systemMessage,
                  allTools,
                  sessionId,
                });
                thresholdCompaction.record(boundary.threshold);
              } catch (compactionError) {
                if (isAbortError(compactionError)) {
                  throw compactionError;
                }
                thresholdCompaction.record(boundary.threshold, compactionError);
                logException(
                  compactionError,
                  '[Compaction] Boundary compaction failed; continuing without compaction',
                  { modelId: modelSetting, reason: trigger }
                );
                getSessionController().setWorkingState(
                  DroidWorkingState.StreamingAssistantMessage
                );
              }
              // What decides the acknowledgement: a compaction that fails
              // after a stop aborted it rethrows above as that stop, whatever
              // threw, and no acknowledgement is written; a summary committed
              // before the failure stays saved. A compaction that returns
              // after saving its summary served the request. The
              // acknowledgement follows the compaction because the tail the
              // compaction keeps can drop the request's own tool result.
              if (trigger === CompactionReason.Model) {
                // A summary saved before the compaction threw still compressed.
                // The saved record's id says so; the request-history
                // projection of the refs can be a new object for the same
                // summary.
                const compacted =
                  this.summaryRefs.latestLlm?.id !== summaryIdBefore;
                if (!compacted && !this.turnStopRequested) {
                  // No summary restarted accrual, so the baseline that
                  // admitted this request can admit the next, and every one
                  // that reaches the summarizer is another provider call.
                  // Restarting here makes the next request wait for the
                  // minimum accrual. A stopped run keeps its accrual, and the
                  // stop is read here because a compaction stopped in its
                  // last await returns instead of throwing.
                  restartSessionCompressAccrual(sessionId);
                }
                await persistLlmOnlyReminder(
                  this.params.updateAction,
                  sessionCompressAcknowledgement(contextUsage, compacted),
                  {
                    compactionSummaryId: this.lastSummaryRef?.id,
                    sessionId,
                    harnessReminder: HarnessReminder.CompressAcknowledgement,
                  }
                );
              }
            } else if (boundary.meterLevel !== undefined) {
              const history = this.params.getConversationHistory();
              const meterReminder = contextMeterReminder(
                boundary.meterLevel,
                contextUsage,
                history.slice(
                  resolveSummarySuffixStart(history, this.lastSummaryRef)
                )
              );
              if (meterReminder) {
                await persistLlmOnlyReminder(
                  this.params.updateAction,
                  meterReminder,
                  {
                    compactionSummaryId: this.lastSummaryRef?.id,
                    sessionId,
                    harnessReminder: HarnessReminder.ContextMeter,
                  }
                );
              }
            }
          }

          // Only a length stop is caused by how long the model reasoned; a
          // context-window or pause stop keeps the effort. Decided before the
          // drain below, so a background completion landing here cannot skip
          // it, while visible steering drained there still lifts it. A stop
          // that landed while the response was persisted ends the turn at the
          // checkpoint below and must not lower the effort first.
          if (
            !this.turnStopRequested &&
            !hasToolUse &&
            streamingResult.content.trim().length === 0 &&
            streamingResult.stopReason === LanguageModelFinishReason.Length
          ) {
            const levels = reasoningEffortStepDown?.levels ?? 0;
            const from = lowerReasoningEffortForModel(
              modelSetting,
              reasoningEffort,
              levels
            );
            const to = lowerReasoningEffortForModel(
              modelSetting,
              reasoningEffort,
              levels + 1
            );
            if (to !== from) {
              setReasoningEffortStepDown({
                modelId: modelSetting,
                selectedEffort: reasoningEffort,
                levels: levels + 1,
                announcedLevels: reasoningEffortStepDown?.announcedLevels ?? 0,
              });
              logInfo(
                '[Agent] Lowering reasoning effort after a thinking-only stop',
                { modelId: modelSetting, previousState: from, newState: to }
              );
            }
          }

          // Consume steering at every response boundary, including text-only
          // recovery turns that would otherwise leave it behind the backlog.
          const queuedMessagesInjected =
            await drainAndInjectQueuedUserMessages();

          // Deliver a dirty MCP auth state at this safe boundary (tool
          // results have landed) so a mid-turn change reaches the very next
          // request and never splits an in-flight tool_use/tool_result pair.
          if (this.mcpAuthStateDirty) {
            await this.appendMcpAuthReminderIfChanged();
          }

          // A tool catalog that settled after this turn's snapshot (a first
          // connector fetch the bounded turn start stopped waiting for, MCP
          // servers that finished connecting, a refresh that landed mid-turn)
          // is delivered at the same boundary.
          // A request that replayed main's pinned tools cannot offer what
          // settles.
          const offeredBeforeBoundary = offeredToolNames;
          const settledCatalog =
            requestPinModelId !== null
              ? {
                  offered: offeredBeforeBoundary,
                  observed: observedToolNames,
                  catalog: null,
                  earnedBy: [],
                  pending: [],
                }
              : await this.deliverSettledToolCatalog({
                  sessionId,
                  turnId: catalogTurnId,
                  offered: offeredBeforeBoundary,
                  observed: observedToolNames,
                });
          offeredToolNames = settledCatalog.offered;
          observedToolNames = settledCatalog.observed;
          if (settledCatalog.catalog !== null) {
            // Compaction reattaches its text once no persisted copy is left,
            // so it must describe the rebuilt catalog, not the turn-start one.
            turnCatalog = settledCatalog.catalog;
          }
          const catalogContinuationEarnedBy = settledCatalog.earnedBy;
          const catalogSettlements = settledCatalog.pending;
          // The boundary's appends await persistence with nothing in flight
          // for stopAgent() to abort, so a stop landing during them leaves
          // only the latch. A removal-only announcement earns no nudge whose
          // own latch check would end the turn, so read it here.
          if (this.turnStopRequested) {
            wasCancelled = true;
            progressOutcome = AgentPhaseOutcome.Cancelled;
            this.turnExit.ending = AgentTurnEnding.Cancelled;
            break;
          }

          // Work only becomes demonstrably multi-step partway through a turn,
          // and the turn-start check cannot see that: it ran before any of
          // these tool calls existed. Re-check at the same safe boundary so a
          // long tool burst is nudged while it is still running instead of
          // after the user sends their next message.
          if (hasToolUse && !todoSuggestionSent) {
            todoSuggestionSent =
              await this.maybeAppendTodoSuggestion(sessionId);
          }
          if (hasToolUse && !todoStaleReminderSent) {
            todoStaleReminderSent =
              await this.maybeAppendStaleTodoReminder(sessionId);
          }

          if (!hasToolUse) {
            await this.finalizePluginSetupReminder(
              pendingPluginSetupReminder,
              false
            );
            pendingPluginSetupReminder = '';
            const rawTrimmedLen = streamingResult.content.trim().length;
            const visibleLen =
              getVisibleAssistantOutput(streamingResult).length;
            if (visibleLen > 0) {
              // Visible output is real progress, so the no-output run is
              // broken — only back-to-back no-output turns should count toward
              // the cap, even across continuation branches (incomplete-stop and
              // the todo-completion reminder) that `continue` after output.
              consecutiveNoOutputTurns = 0;
            }

            if (queuedMessagesInjected) {
              continue;
            }

            // A truncated answer needs the completion nudge below first: the
            // settled catalog is already announced in history, so that
            // continuation request carries the new tools and the catalog's
            // one request stays unspent for a later boundary.
            if (
              catalogContinuationEarnedBy.length > 0 &&
              !catalogFollowUpSpent &&
              !shouldContinueFromIncompleteStop(streamingResult.stopReason)
            ) {
              // Spent before the append so a failed append cannot earn this
              // request again at a later boundary.
              catalogFollowUpSpent = true;
              logInfo(
                '[Agent] Tool catalog settled with new tools, continuing agent loop',
                { sessionId, source: catalogContinuationEarnedBy.join(',') }
              );
              if (
                await this.persistLoopNudge(
                  wrapInSystemReminder(TOOL_CATALOG_SETTLED_REMINDER),
                  HarnessReminder.ToolCatalogSettled
                )
              ) {
                catalogFollowUp = {
                  earnedBy: catalogContinuationEarnedBy,
                  offeredBefore: offeredBeforeBoundary,
                };
                continue;
              }
              endTurnAfterRefusedNudge(catalogSettlements);
              break;
            }

            if (shouldContinueFromIncompleteStop(streamingResult.stopReason)) {
              // A truncated response with no visible output counts toward the
              // no-output cap, so a model that keeps exhausting its output
              // budget on thinking stops instead of resending without bound.
              if (visibleLen === 0) {
                consecutiveNoOutputTurns += 1;
                if (
                  consecutiveNoOutputTurns >= MAX_CONSECUTIVE_NO_OUTPUT_TURNS
                ) {
                  logWarn(
                    '[Agent] Stopping run after consecutive incomplete responses with no output',
                    {
                      count: consecutiveNoOutputTurns,
                      reason: streamingResult.stopReason,
                    }
                  );
                  // A larger output budget only helps a length stop; a
                  // context-window or pause stop needs neutral advice.
                  this.persistSystem(
                    getI18n().t(
                      streamingResult.stopReason ===
                        LanguageModelFinishReason.Length
                        ? 'errors:agent.incompleteResponseNoOutput'
                        : 'errors:agent.incompleteResponseNoOutputGeneric'
                    ),
                    MessageVisibility.UserOnly
                  );
                  progressOutcome = AgentPhaseOutcome.Success;
                  this.turnExit.ending = AgentTurnEnding.IncompleteNoOutputCap;
                  break;
                }
              }
              // Request preparation drops an assistant turn with no text or
              // tool call whatever stopped it, so there is nothing to continue.
              // That includes a pause stop: the stream parser keeps no
              // server-tool blocks, so a paused turn's thinking is dropped too.
              const reasoningDiscarded = rawTrimmedLen === 0;
              const incompleteNudge = reasoningDiscarded
                ? wrapInSystemReminder(REASONING_DISCARDED_NUDGE)
                : INCOMPLETE_RESPONSE_NUDGE;
              logInfo(
                '[Agent] Response ended before completion, continuing agent loop',
                {
                  reason: streamingResult.stopReason,
                }
              );
              // A response with no text or tool call is filtered
              // out of the history the next request is built from, so after a
              // repeated stop the previous nudge is still its last message.
              if (
                await this.persistLoopNudge(
                  incompleteNudge,
                  HarnessReminder.IncompleteResponse,
                  { skipIfLast: true }
                )
              ) {
                continue;
              }
              endTurnAfterRefusedNudge(catalogSettlements);
              break;
            }

            if (visibleLen === 0) {
              // Nothing back for the follow-up a settled catalog earned is the
              // reply its reminder asks for when none of the added tools
              // apply, not a stalled model: the turn ends here, with no nudge
              // and no count toward the no-output cap. Nothing was persisted
              // or rendered for it either: an empty response appends no
              // assistant message above, and an empty draft renders nothing.
              if (
                catalogFollowUpOutcome === LateToolCatalogFollowUpOutcome.Silent
              ) {
                logInfo('[Agent] Tool catalog follow-up ended silently', {
                  sessionId,
                  source: catalogFollowUpEnding?.earnedBy.join(','),
                });
                pendingCatalogSettlements = catalogSettlements;
                progressOutcome = AgentPhaseOutcome.Success;
                this.turnExit.ending = AgentTurnEnding.CatalogFollowUpSilent;
                finishedOnModelStop =
                  streamingResult.stopReason === LanguageModelFinishReason.Stop;
                break;
              }

              // Anti-runaway: after a Todo reminder nudge, treat *truly empty*
              // content as "model has nothing left to say" and exit cleanly.
              // Thinking-tag-only content (rawTrimmedLen > 0) must still
              // continue, otherwise CL-452 silent-completion regresses on the
              // post-reminder turn.
              if (todoCompletionReminderSent && rawTrimmedLen === 0) {
                progressOutcome = AgentPhaseOutcome.Success;
                this.turnExit.ending = AgentTurnEnding.EmptyAfterTodoReminder;
                finishedOnModelStop =
                  streamingResult.stopReason === LanguageModelFinishReason.Stop;
                break;
              }

              // A watch-note wake can legitimately end without a message when
              // the update carries nothing the user needs to hear about. On
              // Chat Completions models there is no provider end-of-turn
              // marker, so accept a truly empty normal stop as intentional
              // silence while still recovering dropped/incomplete stops and
              // thinking-tag-only replies (rawTrimmedLen > 0).
              if (
                turnOpener?.sender?.kind === WORK_UPDATE_SENDER_KIND &&
                rawTrimmedLen === 0 &&
                streamingResult.stopReason === LanguageModelFinishReason.Stop
              ) {
                logInfo(
                  '[Agent] Watch-note turn ended silently with no message',
                  { sessionId }
                );
                progressOutcome = AgentPhaseOutcome.Success;
                this.turnExit.ending = AgentTurnEnding.WatchNoteSilent;
                finishedOnModelStop = true;
                break;
              }

              // The provider explicitly closed the turn with a completed
              // assistant message carrying no content: the model chose to say
              // nothing, so nudging it to continue only burns turns until the
              // consecutive-no-output cap trips. Thinking-tag-only content
              // (rawTrimmedLen > 0) still continues, per CL-452.
              if (
                providerClosedAssistantTurn(streamingResult) &&
                rawTrimmedLen === 0
              ) {
                logInfo(
                  '[Agent] Provider closed the turn with an empty assistant message, ending run'
                );
                progressOutcome = AgentPhaseOutcome.Success;
                this.turnExit.ending = AgentTurnEnding.ProviderClosedEmpty;
                finishedOnModelStop =
                  streamingResult.stopReason === LanguageModelFinishReason.Stop;
                break;
              }

              consecutiveNoOutputTurns += 1;
              if (consecutiveNoOutputTurns >= MAX_CONSECUTIVE_NO_OUTPUT_TURNS) {
                logWarn(
                  '[Agent] Stopping run after consecutive no-output turns',
                  { count: consecutiveNoOutputTurns }
                );
                this.persistSystem(
                  'The model produced several consecutive responses with no visible output and no tool calls, so the agent stopped to avoid consuming the session without making progress. Send a new message to continue.',
                  MessageVisibility.UserOnly
                );
                progressOutcome = AgentPhaseOutcome.Success;
                this.turnExit.ending = AgentTurnEnding.NoOutputCap;
                break;
              }

              logInfo(
                '[Agent] Response had no visible output, continuing agent loop',
                {
                  length: rawTrimmedLen,
                }
              );
              if (
                await this.persistLoopNudge(
                  wrapInSystemReminder('Continue.'),
                  HarnessReminder.Continue
                )
              ) {
                continue;
              }
              endTurnAfterRefusedNudge(catalogSettlements);
              break;
            }

            const latestTodoState = sessionService.getLatestTodoState();
            // The todo-completion reminder is an interactive-UX nudge: where
            // the final message is the result, injecting it would make the
            // model overwrite its report with a "Plan is up-to-date." stub.
            const suppressTodoCompletionReminder =
              this.finalMessageIsTheResult(userMessageRun?.outputFormat) ||
              !isTodoWriteEnabledForSession();
            if (
              !suppressTodoCompletionReminder &&
              latestTodoState &&
              shouldSendTodoCompletionReminder(
                latestTodoState,
                todoCompletionReminderSent,
                isTodoPlanFreshlyUpdated(
                  this.params.getRawConversationHistory()
                )
              )
            ) {
              todoCompletionReminderSent = true;
              if (
                await this.persistLoopNudge(
                  buildTodoCompletionReminder(getEffectiveToolExecutionMode()),
                  HarnessReminder.TodoCompletion
                )
              ) {
                continue;
              }
              endTurnAfterRefusedNudge(catalogSettlements);
              break;
            }

            pendingCatalogSettlements = catalogSettlements;
            progressOutcome = AgentPhaseOutcome.Success;
            this.turnExit.ending = AgentTurnEnding.Finished;
            finishedOnModelStop =
              streamingResult.stopReason === LanguageModelFinishReason.Stop;

            break;
          } else {
            // A tool call breaks the no-output run. Repeated calls are only a
            // no-progress loop when both their inputs and observable results
            // stay the same; polling calls with changing output must continue.
            // Turns of hidden refusals repeat whatever their inputs.
            consecutiveNoOutputTurns = 0;
            const toolCallSignature = computeToolCallSignature(
              toolUsesForPersistence
            );
            const hiddenRefusals =
              toolResultSignature === HIDDEN_REFUSALS_SIGNATURE;
            if (
              toolCallSignature !== null &&
              toolResultSignature !== null &&
              (hiddenRefusals || toolCallSignature === lastToolCallSignature) &&
              toolResultSignature === lastToolResultSignature
            ) {
              consecutiveIdenticalToolTurns += 1;
            } else {
              consecutiveIdenticalToolTurns = 1;
            }
            lastToolCallSignature = toolCallSignature;
            lastToolResultSignature = toolResultSignature;

            const identicalToolCallPolicy = getIdenticalToolCallPolicy(
              toolUsesForPersistence,
              hiddenRefusals
            );
            if (
              consecutiveIdenticalToolTurns >= identicalToolCallPolicy.stopAt
            ) {
              logWarn(
                '[Agent] Stopping run after repeated identical tool calls',
                {
                  count: consecutiveIdenticalToolTurns,
                  limit: identicalToolCallPolicy.stopAt,
                  toolNames: toolUsesForPersistence.map((t) => t.name),
                }
              );
              const stopNotice = hiddenRefusals
                ? `The model's Scripts were refused before running ${consecutiveIdenticalToolTurns} times in a row, so the agent stopped to avoid consuming the session in a loop. Send a new message to continue.`
                : 'The model repeatedly issued the same tool call with identical arguments without making progress, so the agent stopped to avoid consuming the session in a loop. Send a new message to continue.';
              this.persistSystem(stopNotice, MessageVisibility.UserOnly);
              // A safety abort, not a completed turn: hosts report a failed
              // turn whose result is this notice, and telemetry records the
              // no-progress stop.
              this.endTurnOnReportedError(
                new MetaError(stopNotice),
                AgentTurnCompletionReason.Error,
                turnSessionId
              );
              errorMessage = 'repeated_identical_tool_calls';
              terminalErrorType = 'repeated_identical_tool_calls';
              progressOutcome = AgentPhaseOutcome.Error;
              this.turnExit.ending = AgentTurnEnding.RepeatedIdenticalToolCalls;
              // Input queued for the end of the loop starts its own turn from
              // the host: answered in this run, it would clear the failure
              // and complete this request as its own.
              endsWithoutFollowUp = true;
              break;
            }

            if (
              consecutiveIdenticalToolTurns === identicalToolCallPolicy.nudgeAt
            ) {
              await persistLlmOnlyReminder(
                this.params.updateAction,
                wrapInSystemReminder(
                  `You repeated identical tool calls ${consecutiveIdenticalToolTurns} times. Review the previous results and adjust the tool arguments or approach before continuing.`
                ),
                {
                  sessionId,
                  harnessReminder: HarnessReminder.IdenticalToolCalls,
                }
              );
            }

            this.setState((prev) => ({
              ...prev,
              status: {
                ...prev.status,
                state: AgentStatusState.Thinking,
              },
            }));
            // After tool execution, tell the client we're back to streaming
            // so the UI transitions out of "Executing" before the next LLM
            // turn's thinking/text deltas arrive.
            getSessionController().setWorkingState(
              DroidWorkingState.StreamingAssistantMessage
            );
          }
        } catch (error) {
          // A hook's stop reason can say "aborted"; the stop still ends the
          // turn as the hook's, below.
          if (!(error instanceof HookStopError) && isAbortError(error)) {
            wasCancelled = true;
            progressOutcome = AgentPhaseOutcome.Cancelled;
            this.persistSystem(ABORT_NOTICE_TEXT, MessageVisibility.UserOnly);
            this.turnExit.ending = AgentTurnEnding.Cancelled;
            break;
          }
          throw error;
        } finally {
          iterationSpan.end();
        }
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Unknown error';
      terminalErrorType = extractAgentErrorType(error);

      // Prefer typed `.status`; fall back to a leading "402 " to avoid
      // matching mid-message substrings.
      const isPaymentRequired402 =
        (error as { status?: number })?.status === 402 ||
        /^402\b/.test(errorMessage);
      // A displayable Factory 402 (org credit limit) gets the managed quota
      // UX even on BYOK models, instead of BYOK provider guidance.
      const factoryBody = isPaymentRequired402
        ? getFactoryDisplayable402Body(error)
        : null;
      const isFactoryQuota402 = factoryBody !== null;

      if (error instanceof HookStopError) {
        endsWithoutFollowUp = true;
        this._hookStop = error;
        this.turnExit.ending = AgentTurnEnding.HookStop;
        progressOutcome = AgentPhaseOutcome.Error;
        this.setAgentIdle();
        telemetryClient.setModelId(null);
        // A hook that stops the run ends the turn as an error carrying its
        // stop reason, so exec reports a failure instead of an empty success.
        this.setState((prev) => ({
          ...prev,
          status: {
            ...prev.status,
            state: AgentStatusState.Idle,
          },
          error: errorMessage,
          errorCompletionReason: AgentTurnCompletionReason.Error,
        }));
        this.emitTurnError({ error, turnSessionId });
        return true;
      }

      if (error instanceof SubmittedMessageNotSavedError) {
        this.endTurnOnUnsavedSubmission(error, turnSessionId);
        progressOutcome = AgentPhaseOutcome.Error;
      } else if (error instanceof TurnRecordNotSavedError) {
        endsWithoutFollowUp = true;
        this.endTurnOnUnsavedRecord(error, turnSessionId);
        progressOutcome = AgentPhaseOutcome.Error;
      } else {
        const endedByContextLimitCompaction =
          failedCompaction?.reason === CompactionReason.ContextLimit &&
          failedCompaction.error === error;
        const errorCompletionReason = endedByContextLimitCompaction
          ? contextLimitCompactionFailureReason(error)
          : classifyAgentTurnCompletionReason(error);
        endsWithoutFollowUp ||= endedByContextLimitCompaction;
        if (
          errorCompletionReason ===
          AgentTurnCompletionReason.ModelUsageExhausted
        ) {
          this.turnExit.usageLimit = classifyAgentTurnUsageLimit(error);
        }
        const isManagedAuthError =
          !modelConfig.isCustom && isAuthenticationError(error);
        // The sender can replace the model before it dispatches (a removed
        // custom id, a retired model), so a refused request is read against
        // the model the sender recorded on the error, not the one asked for.
        const isProxyInvalidModel = isProxyInvalidModelError(error);
        const refusedModel =
          isProxyInvalidModel && error instanceof Error
            ? LLMError.getSentModel(error)
            : undefined;
        const errorModelIsCustom =
          refusedModel?.isCustomModel ??
          (failedCompaction && failedCompaction.error === error
            ? failedCompaction.isCustom
            : modelConfig.isCustom);
        const errorModelId =
          refusedModel?.modelId ??
          (failedCompaction && failedCompaction.error === error
            ? (failedCompaction.refusedModelId ??
              failedCompaction.modelId ??
              modelSetting)
            : modelSetting);
        const isManagedProxyGateForbidden =
          !errorModelIsCustom && isProxyGateForbiddenError(error);
        const isManagedProxyInvalidModel =
          !errorModelIsCustom && isProxyInvalidModel;
        const proxyNoticeLocale =
          isManagedProxyGateForbidden || isManagedProxyInvalidModel
            ? await loadUserLocale(
                getSettingsService().getSettings().general?.locale
              )
            : undefined;
        // Computed once for `state.error` and the AgentError notification;
        // custom (BYOK) endpoints can return any body, so they keep the raw text.
        const reasoningEffortPolicyRejection = errorModelIsCustom
          ? undefined
          : getReasoningEffortPolicyRejectionMessage(error);
        const userMessage =
          reasoningEffortPolicyRejection ??
          (isManagedProxyGateForbidden
            ? getI18n().t('errors:agent.proxyGateForbidden', {
                lng: proxyNoticeLocale,
              })
            : isManagedProxyInvalidModel
              ? getI18n().t('errors:agent.modelNotAvailable', {
                  lng: proxyNoticeLocale,
                  model: getTuiModelDisplayInfo(errorModelId).displayName,
                })
              : isRequestTooLargeError(error)
                ? getI18n().t('errors:agent.requestTooLarge')
                : undefined);

        if (errorMessage.includes('Request was aborted')) {
          logWarn('[Agent] Request was aborted by user', {
            cause: error,
          });
        } else if (isManagedAuthError) {
          logWarn('[Agent] Request failed due to authentication error', {
            cause: error,
          });
        } else if (error instanceof DiskAdmissionRefusedError) {
          endsWithoutFollowUp = true;
          logWarn('[Agent] Turn refused on a full disk', { cause: error });
        } else if (
          isFactoryUsageLimitFailure({
            modelId: modelSetting,
            isPaymentRequired: isPaymentRequired402,
            isFactoryQuota: isFactoryQuota402,
          })
        ) {
          logWarn('[Agent] Request failed due to payment required', {
            cause: error,
          });
        } else if (reasoningEffortPolicyRejection !== undefined) {
          endsWithoutFollowUp = true;
          // An organization policy decision, not an agent fault.
          logWarn('[Agent] Request rejected by reasoning effort policy', {
            modelId: modelSetting,
          });
        } else {
          logAgentException(error, '[Agent] runAgent error', {
            severity: 'severe',
            modelId: isManagedProxyInvalidModel ? errorModelId : modelSetting,
          });
        }

        // A leased-credential failure keeps the timeout or dropped connection
        // that caused it as its `cause`; it needs the BYOK credential guidance,
        // not the generic network or timeout copy.
        const isLeasedCredentialError = isLeasedCredentialFailure(error);
        const errorCustomModel = findCustomModel(
          errorModelId,
          getSettingsService().getCustomModels()
        );
        // Read from the live error, beside the reason it is classified from.
        this.turnExit.failureFacts = classifyLlmFailureFacts(error, {
          // A summarizer refusal rethrown after its moderation fallback belongs
          // to the model that refused, not to the fallback the gate flag follows.
          isCustomModel:
            failedCompaction &&
            failedCompaction.error === error &&
            failedCompaction.refusedModelId !== undefined
              ? errorCustomModel !== null
              : errorModelIsCustom === true,
          modelId: errorModelId,
          leasedCredentialFailure: isLeasedCredentialError,
          apiKeyHelperTimeout: ModelInit.isApiKeyHelperTimeout(
            error,
            errorCustomModel
          ),
        });
        if (isManagedProxyInvalidModel) {
          this.turnExit.modelRefusal = userMessage;
        }
        this.setState((prev) => ({
          ...prev,
          error: isManagedAuthError
            ? getI18n().t('errors:agent.authError', {
                message: getAuthErrorMessage(),
              })
            : (userMessage ?? errorMessage),
          // Classified here, at the catch site, because only the live error
          // object still carries the machine-readable class (`.status`,
          // `LLMError.getReason()`, the `cause` chain). Re-deriving the class
          // from the flattened `error` string at the idle boundary collapses
          // 402/403/network failures into the generic `Error` reason, which is
          // how daemon-hosted automation runs recorded `agent_error` instead
          // of their per-class run-failure reasons (AUT-2075).
          errorCompletionReason,
        }));
        ghosttyProgressMarkError();
        progressOutcome = AgentPhaseOutcome.Error;

        this.emitTurnError({ error, turnSessionId, userMessage });

        const networkCause = isLeasedCredentialError
          ? undefined
          : classifyNetworkFailureCause(error);
        if (isOverloadedError(error)) {
          this.persistSystem(
            getI18n().t('errors:agent.overloaded'),
            MessageVisibility.UserOnly
          );
        } else if (isContentModerationError(error)) {
          this.retractInFlightAssistantMessage();
          const refusal =
            error instanceof LLMContentModerationError ? error : undefined;
          recordRefusalOutcome('ended', modelSetting, error);
          logWarn('[Agent] Refusal surfaced to user', {
            modelId: modelSetting,
            refusalCategory: refusal?.refusalCategory,
            refusalExplanation: refusal?.refusalExplanation,
            source: 'agent_loop',
          });
          this.persistSystem(
            getI18n().t('errors:agent.contentModeration'),
            MessageVisibility.UserOnly
          );
        } else if (userMessage) {
          this.persistSystem(userMessage, MessageVisibility.UserOnly);
        } else if (error instanceof LLMEmptyResponseError) {
          this.persistSystem(
            error.getHumanReadableMessage(),
            MessageVisibility.UserOnly
          );
        } else if (error instanceof LLMOutputDegenerationError) {
          this.persistSystem(
            error.getHumanReadableMessage(),
            MessageVisibility.UserOnly
          );
        } else if (isManagedAuthError) {
          this.persistSystem(getAuthErrorMessage(), MessageVisibility.UserOnly);
        } else if (networkCause !== undefined) {
          // Managed endpoints (api.factory.ai, a Prem host) are an
          // implementation detail, so only a BYOK endpoint the user configured
          // is named.
          let host = getI18n().t('errors:agent.networkServerFallback');
          if (modelConfig.isCustom) {
            host = getI18n().t('errors:agent.networkEndpointFallback');
            const byokModel = findCustomModel(
              modelSetting,
              getSettingsService().getCustomModels()
            );
            try {
              if (byokModel?.baseUrl) {
                host = new URL(byokModel.baseUrl).origin;
              }
            } catch {
              // Keep the localized fallback when the configured endpoint is
              // malformed.
            }
          }

          const networkMessage = getI18n().t(getNetworkErrorKey(networkCause), {
            host,
          });
          this.persistSystem(networkMessage, MessageVisibility.UserOnly);
        } else if (
          ModelInit.isApiKeyHelperTimeout(
            error,
            findCustomModel(
              modelSetting,
              getSettingsService().getCustomModels()
            )
          )
        ) {
          this.persistSystem(error.message, MessageVisibility.UserOnly);
        } else if (!isLeasedCredentialError && isTimeoutError(error)) {
          this.persistSystem(
            'The AI model timed out. Please retry or switch models with /model.',
            MessageVisibility.UserOnly
          );
        } else if (
          !isLeasedCredentialError &&
          (errorMessage.includes('Connection error') ||
            errorMessage.includes('fetch'))
        ) {
          this.persistSystem(
            getI18n().t('errors:agent.networkError', {
              message: errorMessage,
            }),
            MessageVisibility.UserOnly
          );
        } else if (modelConfig.isCustom && !isFactoryQuota402) {
          const byokModel =
            findCustomModel(
              modelSetting,
              getSettingsService().getCustomModels()
            ) ?? null;
          const mcpServerNames = Object.keys(
            getMcpServiceIfCreated()?.listServers() ?? {}
          )
            .sort()
            .join(', ');

          const { key, params } = selectByokErrorMessage({
            error,
            errorMessage,
            customModel: byokModel,
            mcpServerNames,
          });
          this.persistSystem(
            getI18n().t(key, params),
            MessageVisibility.UserOnly
          );
        } else if (errorMessage.includes('invalid_request_error')) {
          const validationMatch = errorMessage.match(
            /messages\.\d+\.content\.\d+: (.+)/
          );
          if (validationMatch) {
            this.persistSystem(
              getI18n().t('errors:agent.apiValidationErrorSpecific', {
                detail: validationMatch[1],
              }),
              MessageVisibility.UserOnly
            );
          } else {
            this.persistSystem(
              getI18n().t('errors:agent.apiValidationErrorGeneric', {
                message: errorMessage,
              }),
              MessageVisibility.UserOnly
            );
          }
        } else if (isPaymentRequired402) {
          // Render the backend's `detail` verbatim when it set
          // `displayToUser: true`; otherwise (e.g. BYOK upstream billing)
          // surface the raw error text.
          if (factoryBody && isNoActiveSubscription402Body(factoryBody)) {
            // No plan is not a limit that resets, so skip the re-check advice
            // and the "limit cleared" recovery note it arms.
            this.persistSystem(
              getI18n().t('errors:agent.noActiveSubscriptionDetail', {
                detail: factoryBody.detail,
              }),
              MessageVisibility.UserOnly
            );
          } else if (
            factoryBody &&
            isWorkstreamBudgetReached402Body(factoryBody)
          ) {
            // Prem's detail already says who can raise the workstream's
            // limit; the account-limit advice and its "limit cleared" note
            // do not apply.
            this.persistSystem(factoryBody.detail, MessageVisibility.UserOnly);
          } else if (factoryBody) {
            sessionService.markDisplayableCreditLimit402();
            this.persistSystem(
              getI18n().t('errors:agent.tokenLimitReachedDetail', {
                detail: factoryBody.detail,
              }),
              MessageVisibility.UserOnly
            );
          } else {
            this.persistSystem(
              getI18n().t('errors:agent.errorPrefix', {
                message: errorMessage,
              }),
              MessageVisibility.UserOnly
            );
          }
        } else {
          this.persistSystem(
            getI18n().t('errors:agent.errorPrefix', {
              message: errorMessage,
            }),
            MessageVisibility.UserOnly
          );
        }
      }
      telemetryClient.setModelId(null);
    } finally {
      if (systemInfoRefreshOwed) sessionService.markSystemInfoRefreshNeeded();
      // A send that fails never reaches onStreamingComplete, so the draft it
      // opened is still the anchor that notices are spliced ahead of. Close
      // it as an aborted stream's draft is closed, so notices added from
      // here on, this turn's wrap-up included, are appended in the order
      // they arrive. A completed or retracted draft is already closed, and
      // this is a no-op.
      this.params.finalizeAssistantMessage({ wasAborted: true });
      sessionService.endProviderRoutingTurn(
        providerRoutingTurnId,
        turnSessionId ?? null
      );
      try {
        await wrapUpTurn();
      } finally {
        // After wrap-up, whose end-of-turn hooks still belong to the turn.
        retireTurnCapture(openedTurnContext);
      }
    }

    if (missionWrapUpFailure) {
      throw missionWrapUpFailure.error;
    }

    if (endOfTurnContinuationError) {
      throw endOfTurnContinuationError;
    }

    if (queuedEndOfLoopMessage) {
      this.runningRef = false;
      const queuedMessage = queuedEndOfLoopMessage;
      const openQueuedTurn = () =>
        this.continueTurn({
          message: queuedMessage.text,
          content: queuedMessage.content,
          images: queuedMessage.images,
          files: queuedMessage.files,
          hookContext: queuedMessage.hookContext,
          outputFormat: queuedMessage.outputFormat,
          messageId: queuedMessage.messageId,
          hostTurnId,
          coalesced: true,
          role: queuedMessage.role,
          visibility: queuedMessage.visibility,
          requestId: queuedMessage.requestId,
          userMessageSource: queuedMessage.userMessageSource,
          sender: queuedMessage.sender,
          author: queuedMessage.author,
          mentions: queuedMessage.mentions,
          docCommentThread: queuedMessage.docCommentThread,
          activeFile: queuedMessage.activeFile,
          literalText: queuedMessage.literalText,
          boundSessionId: queuedMessage.boundSessionId,
          replyTo: queuedMessage.replyTo,
        });
      // This call still runs inside the request of the turn that just ended,
      // which another caller may have sent. The queued message opens a turn
      // of its own, so that turn runs as the caller that queued it. A message
      // whose caller is unknown keeps the ending turn's caller.
      return queuedMessage.requestAttribution
        ? runWithAttribution(queuedMessage.requestAttribution, openQueuedTurn)
        : openQueuedTurn();
    }

    if (endOfTurnContinuationText) {
      this.runningRef = false;
      return this.continueTurn({
        message: endOfTurnContinuationText,
        hostTurnId,
        providerRoutingTurnId,
        role: MessageRole.User,
        visibility: MessageVisibility.LLMOnly,
        structuredOutputObligation: this.structuredOutputObligation,
        continuation: {
          catalogContinuationSpent: catalogFollowUpSpent,
          stopHookActive: false,
          usageTurnAttribution,
        },
      });
    }

    // Handle Stop hook continuation
    if (shouldContinueFromStopHook && stopHookReasonToInject) {
      logInfo('[Agent] Continuing with Stop hook reason', {
        length: stopHookReasonToInject.length,
      });

      this.runningRef = false;

      return this.continueTurn({
        message: stopHookReasonToInject,
        messageId: getStopHookContinuationMessageId(generateUUID()),
        hostTurnId,
        providerRoutingTurnId,
        structuredOutputObligation: this.structuredOutputObligation,
        continuation: {
          catalogContinuationSpent: catalogFollowUpSpent,
          stopHookActive: true,
          usageTurnAttribution,
        },
      });
    }

    return true;
  }

  // A queued-message, continuation or Stop-hook run continues the turn that
  // dispatched it, so a stop since that run's call entered ends it too,
  // including one that lands in the yield between wrap-up and this call.
  private continueTurn(
    userMessageRun: InternalUserMessageRunParams
  ): Promise<boolean> {
    return this.runAgentInternal(
      { kind: AgentTurnKind.User, userMessageRun },
      this.runStopGeneration
    );
  }

  // ── MCP auth push reminders ──

  /**
   * Subscribe to MCP service events so auth-state changes reach the
   * transcript without waiting for the next user turn. Lazily subscribed at
   * the first turn: the service may not exist at construction, and push
   * deliveries are suppressed until a turn has begun anyway.
   */
  private ensureMcpAuthReminderWatcher(): void {
    if (this.mcpAuthWatcherCleanup) {
      return;
    }
    const mcpService = getMcpServiceIfCreated();
    if (!mcpService) {
      return;
    }
    const watchedEvents: readonly McpServiceEventType[] = [
      McpServiceEventType.SERVERS_RELOADED,
      McpServiceEventType.OAUTH_SUPPORT_UPDATED,
      McpServiceEventType.SERVER_STARTED,
      McpServiceEventType.SERVER_STOPPED,
    ];
    const handler = (): void => {
      // Marked synchronously so the next mid-turn safe boundary delivers the
      // change; the following user turn's turn-start plan heals the
      // transcript otherwise.
      this.mcpAuthStateDirty = true;
    };
    for (const event of watchedEvents) {
      mcpService.on(event, handler);
    }
    this.mcpAuthWatcherCleanup = () => {
      for (const event of watchedEvents) {
        mcpService.off(event, handler);
      }
    };
  }

  /**
   * Append an LLM-only reminder to the transcript. Appending (never
   * inserting) keeps the cached request prefix byte-stable, so a mid-turn
   * reminder costs one cache write rather than a full re-read.
   *
   * Persisted as a User-role message to match the ADD_CONTEXT_MESSAGE reducer:
   * the OpenAI Responses and Bedrock Converse converters drop System-role
   * messages, so a System copy would vanish from requests after a session
   * reload while still suppressing re-announcement.
   *
   * Durable first: a message in request-visible history that the transcript
   * never recorded would be answered once and then vanish on reload, while
   * the in-memory copy kept suppressing its re-announcement. Resolves whether
   * the transcript took the row; one it did not take is published nowhere, so
   * the caller's next chance re-derives the message from state that still
   * shows it undelivered. `sessionId` is the session of the turn the row is
   * for: no transcript takes the row if another session is current at the
   * call, and an admitted row is written to that session's transcript and
   * shown only while that session is current.
   */
  private appendLlmOnlyContextMessage(
    sessionId: string,
    id: string,
    content: ContentBlock[]
  ): Promise<boolean> {
    return persistThenPublish(
      this.params.updateAction,
      buildLlmOnlyContextRow(id, content),
      { compactionSummaryId: this.lastSummaryRef?.id, sessionId }
    );
  }

  /**
   * Store the warning a gate read in this session unless the rows in view
   * already say it, then the user's line, so the user is told only what the
   * transcript holds. Then store the update that MCP has recovered since the
   * latest warning in view, that one included. Each is a row of its own: a
   * turn that answers a stored prompt or resumes pending tools stores no
   * context row to carry one.
   */
  private async settleMcpReadiness(
    warning: McpStatusWarning | undefined,
    sessionId: string
  ): Promise<void> {
    // What both readiness planners read: the session's rows after its summary.
    const history = {
      sessionId,
      getRawHistory: () => this.params.getRawConversationHistory(),
      getSummaryAnchor: () => this.lastSummaryRef,
    };
    const storeForModel = (
      text: string,
      harnessReminder?: HarnessReminder
    ): Promise<boolean> =>
      persistLlmOnlyReminder(this.params.updateAction, text, {
        compactionSummaryId: this.lastSummaryRef?.id,
        sessionId,
        harnessReminder,
      });
    if (
      warning &&
      isMcpStatusWarningOwed(warning, history) &&
      (await storeForModel(warning.llmContext))
    ) {
      await persistThenPublish(
        this.params.updateAction,
        buildSystemNotice(warning.notice, MessageVisibility.UserOnly),
        { sessionId }
      );
    }
    const [recovery] = await buildMcpReadinessRecoveryContext(history);
    if (recovery) {
      await storeForModel(recovery.text, HarnessReminder.McpReadinessRecovery);
    }
  }

  /**
   * Mid-turn counterpart to the turn-start todo suggestion. Returns whether
   * the reminder was appended so the caller can latch it for the rest of the
   * turn.
   */
  private async maybeAppendTodoSuggestion(sessionId: string): Promise<boolean> {
    try {
      const sessionService = getSessionService();
      const history = this.params.getConversationHistory();
      const existingTodos = sessionService.getLatestTodoState();
      if (
        !shouldSuggestTodoWrite({
          todoWriteEnabled: isTodoWriteEnabledForSession(
            sessionService.getCurrentSessionTags()
          ),
          isNudgeExempt: isExemptFromTodoNudges(
            sessionService.getCurrentSessionTags()
          ),
          hasTodoList: Boolean(existingTodos?.todos?.todos?.length),
          // Canonical history includes nested Script calls while LLM history
          // feeds the alreadySuggested dedupe below.
          toolCallsSinceLastTodo: countToolCallsSinceLastTodoWrite(
            this.params.getRawConversationHistory(),
            TODO_WRITE_SUGGEST_THRESHOLD
          ),
          suggestThreshold: TODO_WRITE_SUGGEST_THRESHOLD,
          // Post-summary scan: a copy behind the compaction anchor is
          // excluded from every request, so it must not suppress the nudge.
          alreadySuggested: historyContainsReminderAfterSummary(
            history,
            TODO_WRITE_NOT_CALLED_REMINDER_LEAD,
            this.lastSummaryRef
          ),
        })
      ) {
        return false;
      }
      return await this.appendLlmOnlyContextMessage(
        sessionId,
        `todo-suggest-${generateUUID()}`,
        [
          {
            type: MessageContentBlockType.Text,
            text: buildTodoWriteSuggestion(getEffectiveToolExecutionMode()),
          },
        ]
      );
    } catch (error) {
      logWarn('[Agent] Failed to append mid-turn todo suggestion', {
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
      return false;
    }
  }

  /**
   * Mid-turn counterpart to the turn-start stale-plan reminder. Re-evaluates
   * after each tool batch so a long-running turn is nudged as soon as it
   * crosses the threshold.
   */
  private async maybeAppendStaleTodoReminder(
    sessionId: string
  ): Promise<boolean> {
    try {
      const sessionService = getSessionService();
      const latestTodoState = sessionService.getLatestTodoState();
      // Canonical history includes Script-owned nested calls, including the
      // TodoWrite that starts the plan and the work that makes it stale.
      const toolCallsSinceLastTodo = countToolCallsSinceLastTodoWrite(
        this.params.getRawConversationHistory(),
        TODO_STALE_THRESHOLD
      );
      if (
        !shouldSendStaleTodoReminder({
          todoWriteEnabled: isTodoWriteEnabledForSession(
            sessionService.getCurrentSessionTags()
          ),
          isNudgeExempt: isExemptFromTodoNudges(
            sessionService.getCurrentSessionTags()
          ),
          todoState: latestTodoState,
          toolCallsSinceLastTodo,
          staleThreshold: TODO_STALE_THRESHOLD,
        })
      ) {
        return false;
      }

      return await this.appendLlmOnlyContextMessage(
        sessionId,
        `todo-stale-${generateUUID()}`,
        [
          {
            type: MessageContentBlockType.Text,
            text: buildStaleTodoReminder(toolCallsSinceLastTodo),
          },
        ]
      );
    } catch (error) {
      logWarn('[Agent] Failed to append mid-turn stale todo reminder', {
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
      return false;
    }
  }

  /**
   * The catalog block a snapshot earns against the retained ledger, or null
   * when nothing new needs announcing: an append-only delta for the unified
   * catalog, or the legacy (airgap) listing when no copy of it is retained.
   */
  private planCatalogAnnouncement(
    retainedHistory: readonly FactoryDroidMessage[],
    prepared: PreparedDeferredTools
  ): string | null {
    if (!isUnifiedCatalogReminder(prepared.reminder)) {
      return prepared.reminder !== '' &&
        !retainedHistory.some((message) =>
          messageContainsText(message, prepared.reminder)
        )
        ? prepared.reminder
        : null;
    }
    const announcement = planUnifiedCatalogAnnouncement(
      retainedHistory,
      prepared.reminder,
      prepared.toolExecutionMode,
      // A source's removals are only trustworthy when the snapshot saw that
      // source's whole catalog; otherwise absence means "not visible yet"
      // for that source alone.
      { completeness: prepared.catalogCompleteness }
    );
    if (announcement.kind === 'none') return null;
    // The legacy branch's substring dedupe must not run here: after an
    // add/remove/re-add oscillation the re-add delta is deliberately
    // byte-identical to the original add, and substring matching the
    // retained slice would suppress it forever. Guard only against exact
    // repetition of the newest block of the ledger the snapshot was built
    // for.
    const lastCatalogBlock = lastReminderTextMatching(
      retainedHistory,
      (text) =>
        (isUnifiedToolsReminder(text) || isUnifiedToolsDeltaReminder(text)) &&
        catalogLedgerOf(text) === prepared.toolExecutionMode
    );
    return announcement.text === lastCatalogBlock ? null : announcement.text;
  }

  /**
   * Append the catalog block `prepared` earns against the retained ledger of
   * its mode. False when it earned one that could not be appended.
   */
  private async appendCatalogAnnouncement(
    sessionId: string,
    prepared: PreparedDeferredTools
  ): Promise<boolean> {
    const history = this.params.getConversationHistory();
    const announcement = this.planCatalogAnnouncement(
      history.slice(resolveSummarySuffixStart(history, this.lastSummaryRef)),
      prepared
    );
    return (
      announcement === null ||
      (await this.appendLlmOnlyContextMessage(
        sessionId,
        `tool-catalog-update-${generateUUID()}`,
        [{ type: MessageContentBlockType.Text, text: announcement }]
      ))
    );
  }

  /**
   * Build the catalog for the mode a request runs in, when the turn's was
   * built for another, and append what that mode's ledger lacks. Null when
   * the build failed or the transcript refused the row: the catalog and the
   * tools it offered are taken together or not at all, so a later append is
   * never compared with a set the model was not shown.
   */
  private async prepareCatalogForRequestMode(
    sessionId: string,
    turnId: string | undefined
  ): Promise<PreparedDeferredTools | null> {
    try {
      const prepared = await prepareDeferredToolsForTurn(sessionId, turnId);
      return (await this.appendCatalogAnnouncement(sessionId, prepared))
        ? prepared
        : null;
    } catch (error) {
      logWarn(
        '[Agent] Failed to rebuild the tool catalog for a changed tool execution mode',
        {
          error: error instanceof Error ? error.message : 'Unknown error',
        }
      );
      return null;
    }
  }

  /**
   * Announce a tool catalog that settled after the turn's snapshot. Each
   * settled source's raw listing is compared with the one observed at the
   * last build (a source that build saw as unknown differs from any
   * listing); when any differs, the catalog is rebuilt through the
   * turn-start owner (so the next request's tool descriptors match), the
   * planner's block is appended, and what that rebuild offered and observed
   * become the new sets. The rebuilt reminder is returned so request
   * assembly reattaches it after compaction. Sources still resolving,
   * including a resolution the rebuild itself started, are returned as
   * `pending` so the turn can hand off exactly those. `earnedBy` names the
   * sources whose rebuilt catalog offers a tool the model could not call
   * before: that is a filtered-to-filtered comparison, kept apart from the
   * raw change detection because selection can keep a published tool out
   * of the catalog indefinitely.
   */
  private async deliverSettledToolCatalog(params: {
    sessionId: string;
    turnId: string | undefined;
    offered: LateToolCatalogToolNames;
    observed: LateToolCatalogToolNames;
  }): Promise<{
    offered: LateToolCatalogToolNames;
    observed: LateToolCatalogToolNames;
    catalog: PreparedDeferredTools | null;
    earnedBy: readonly LateToolCatalogSource[];
    pending: readonly LateToolCatalogSettlement[];
  }> {
    const pending: LateToolCatalogSettlement[] = [];
    const published = lateToolCatalogToolNamesNow();
    const observed = { ...params.observed };
    let changed = false;
    for (const source of LATE_TOOL_CATALOG_SOURCES) {
      const settlement = lateToolCatalogSettlement(source);
      if (settlement !== null) {
        pending.push(settlement);
        continue;
      }
      if (!sameToolNames(published[source], params.observed[source])) {
        changed = true;
      }
      observed[source] = published[source];
    }
    const unchanged = {
      offered: params.offered,
      observed: params.observed,
      catalog: null,
      earnedBy: [],
      pending,
    };
    if (!changed) return unchanged;
    let prepared: PreparedDeferredTools;
    // Resolutions the rebuild itself started (the connector owner revisits a
    // listing that settled unavailable once its cooldown allows) and returned
    // before they landed. Read before the announcement is persisted: a
    // listing can publish during that await and clear the owner's resolution
    // while `offered` still describes the snapshot taken before it. Every
    // exit carries them: a rebuild that threw or an append that failed keeps
    // the snapshots above, but what it started is still the idle wake's to
    // hand off.
    const started: LateToolCatalogSettlement[] = [];
    const collectStarted = (): void => {
      for (const source of LATE_TOOL_CATALOG_SOURCES) {
        // A source captured above had a standing entry the rebuild could not
        // replace, and one captured by an earlier pass may have cleared
        // since; only the others are read.
        if (
          [...pending, ...started].some(
            (settlement) => settlement.source === source
          )
        ) {
          continue;
        }
        const settlement = lateToolCatalogSettlement(source);
        if (settlement !== null) started.push(settlement);
      }
    };
    const keepSnapshots = () => {
      collectStarted();
      return { ...unchanged, pending: [...pending, ...started] };
    };
    try {
      prepared = await prepareDeferredToolsForTurn(
        params.sessionId,
        params.turnId
      );
      collectStarted();
      if (!(await this.appendCatalogAnnouncement(params.sessionId, prepared))) {
        return keepSnapshots();
      }
    } catch (error) {
      logWarn('[Agent] Failed to announce the settled tool catalog', {
        sessionId: params.sessionId,
        cause: error,
      });
      return keepSnapshots();
    }
    const offered = prepared.offeredToolNames;
    return {
      offered,
      observed,
      catalog: prepared,
      earnedBy: LATE_TOOL_CATALOG_SOURCES.filter((source) =>
        addsToolNames(offered[source], params.offered[source])
      ),
      pending: [...pending, ...started],
    };
  }

  /**
   * Append the current MCP auth state as a dedicated LLM-only context message
   * when it differs from the last auth-state reminder in the retained
   * transcript. Silent by design (no client event, like turn-start hidden
   * context); no-ops for empty sessions so an untouched session stays unwritten.
   */
  private async appendMcpAuthReminderIfChanged(): Promise<void> {
    // Cleared before the async recompute so events landing mid-check re-mark
    // the bit and get a fresh look at the next consume point.
    this.mcpAuthStateDirty = false;
    try {
      const owningSessionId = this.mcpAuthReminderSessionId;
      if (owningSessionId === null) return;
      const isOwningSessionCurrent = () =>
        getSessionService().getCurrentSessionId() === owningSessionId;
      if (!isOwningSessionCurrent()) {
        return;
      }
      if (this.params.isConversationEmpty()) {
        return;
      }
      const fingerprint = computeMcpAuthStateFingerprint();
      if (
        fingerprint !== null &&
        fingerprint === this.lastMcpAuthPlanFingerprint
      ) {
        return;
      }
      const text = await planMcpAuthReminder(
        buildMcpAuthRequiredServerNames,
        () => {
          // Re-checked after the await: the params and the SessionService
          // write below resolve process-global state, so a session switch
          // mid-await would land this loop's auth state in the new session.
          if (!isOwningSessionCurrent()) {
            return null;
          }
          const history = this.params.getConversationHistory();
          return history.slice(
            resolveSummarySuffixStart(history, this.lastSummaryRef)
          );
        }
      );
      if (!text) {
        this.lastMcpAuthPlanFingerprint = fingerprint;
        return;
      }
      const stored = await this.appendLlmOnlyContextMessage(
        owningSessionId,
        `mcp-auth-status-${generateUUID()}`,
        [{ type: MessageContentBlockType.Text, text }]
      );
      // Recorded only after the durable write: an unstored reminder must not
      // arm the skip and strand an unannounced state until the next
      // fingerprint change.
      if (stored) this.lastMcpAuthPlanFingerprint = fingerprint;
    } catch (error) {
      logWarn('[Agent] Failed to append MCP auth reminder update', {
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  // ── Cleanup ──

  dispose(): void {
    // Abort any in-flight LLM streaming
    this.llmCore.abortStreaming();
    this.llmCore.dispose();

    // Abort any in-flight compaction summarization
    try {
      this.compactionAbortRef?.abort();
    } catch (error) {
      logWarn('[Compaction] Failed to abort compaction during cleanup', {
        cause: error,
      });
    }
    this.compactionAbortRef = null;
    this.turnStopWaitRef?.abort();

    // Cancel running tools and resolve pending confirmations
    this.toolExecutor.cancelAllTools().catch((error) => {
      logWarn('[Agent] Failed to cancel tools during cleanup', {
        cause: error,
      });
    });
    this.toolExecutor.dispose();

    // Clear any unconsumed spec handoff payload
    this._pendingSpecHandoff = null;

    // Stop watching MCP events. A dirty auth state is deliberately not
    // flushed here: dispose can run during process shutdown or a session
    // switch, and an untracked fire-and-forget append racing teardown can
    // land in the wrong session or a half-closed store. The next turn-start
    // plan heals the transcript from scratch instead.
    this.mcpAuthWatcherCleanup?.();
    this.mcpAuthWatcherCleanup = null;

    // Mark agent as idle so no further callbacks fire
    this.runningRef = false;
  }
}
