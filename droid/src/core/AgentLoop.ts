import { createHash } from 'node:crypto';

import { SOFTWARE_FACTORY_CREATION_INTRO } from '@factory/common/api/software-factory';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  DroidExecutionStatus,
  REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
} from '@factory/common/session';
import { SessionTitleAutoStage } from '@factory/common/session/summary';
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
  classifyNetworkFailureCause,
  extractEmptyResponseTelemetry,
  FACTORY_402_REASON_USER_OVER_QUOTA,
  getAutoModelFallbackReason,
  getFactoryDisplayable402Body,
  isAuthenticationError,
  isContentModerationError,
  isContextLimitError,
  isFallbackCreditRejection,
  isOverloadedError,
  isProxyGateForbiddenError,
  isRequestTooLargeError,
  isThinkingSignatureError,
  isTimeoutError,
  LLMContentModerationError,
  LLMContextLengthExceededError,
  LLMEmptyResponseError,
  LLMOutputDegenerationError,
  LLMRequestTooLargeError,
} from '@factory/droid-core/llms/errors';
import { ExplicitHeadersAnthropic } from '@factory/droid-core/llms/provider/anthropic/client';
import { isLeasedCredentialFailure } from '@factory/droid-core/llms/provider/index';
import { ExplicitHeadersOpenAI } from '@factory/droid-core/llms/provider/openai/client';
import { LanguageModelFinishReason } from '@factory/droid-core/streaming/enums';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  MissionState,
  SessionNotificationType,
  StructuredOutputErrorCode,
  type OutputFormat,
  type ToolStreamingUpdate,
  SessionTitleUpdateType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ApiProvider,
  BillingPool,
  ModelID,
  ModelProvider,
  type RouterID,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  ContentBlock,
  DocumentSource,
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  MessageContentBlockType,
  type MessageAuthor,
  type MessageSender,
  MessageVisibility,
  TextBlock,
  ThinkingBlock,
  ToolResultBlock,
  ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyMode,
  ToolExecutionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_START_MISSION_RUN,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { resolveLocale } from '@factory/i18n';
import {
  logInfo,
  logWarn,
  logException,
  Metrics,
  Metric,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthedUser, getCachedInferenceRegion } from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { isAbortError } from '@factory/utils/function';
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
} from '@factory/utils/messages';
import { evaluateMissionAccess } from '@factory/utils/mission';
import { findCustomModel, isBedrockCustomModel } from '@factory/utils/models';
import { isModelAllowedInDeployment } from '@factory/utils/models/policy';
import {
  getMissionV2SessionTagMetadata,
  hasAutomationSessionTag,
  hasMissionV2SessionTag,
  hasRemoteDelegationsSessionTag,
  hasSubagentSessionTag,
  isMissionV2LedgerOn,
} from '@factory/utils/session';

import {
  isUnifiedToolsDeltaReminder,
  isUnifiedToolsReminder,
  planUnifiedCatalogAnnouncement,
  rewriteReminderForToolExecutionMode,
} from '@/agent/deferredTools';
import { createDoSendFunction } from '@/agent/messaging';
import {
  assembleContextMessageContent,
  assembleRequestHistory,
  historyContainsCurrentDateReminderAfterSummary,
  historyContainsReminderAfterSummary,
  historyEndsWithLlmOnlyText,
  messageContainsText,
  stripMessageAttributionHeaders,
} from '@/agent/requestAssembly';
import { getAdvertisableSkills } from '@/agent/tools';
import { openTurnToolContext } from '@/agent/turnContext';
import type { ApprovedSpecNewSessionPayload } from '@/agent/types';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { ABORT_NOTICE_TEXT } from '@/components/chat/constants';
import {
  CONTEXT_MESSAGE_ID_PREFIX,
  ERROR_PREFIX,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@/constants/constants';
import { getSessionController } from '@/controllers/SessionController';
import {
  LATE_TOOL_CATALOG_SOURCES,
  QUEUED_MESSAGES_AT_TURN_END_CONTINUATION,
  REASONING_DISCARDED_NUDGE,
  SPEC_MODE_EXITED_REMINDER,
  TOOL_CATALOG_SETTLED_REMINDER,
} from '@/core/constants';
import {
  EndOfTurnContinuationAction,
  LateToolCatalogFollowUpOutcome,
} from '@/core/enums';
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
import { buildSpecModeReminder } from '@/core/specModeReminder';
import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import {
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
  LateToolCatalogSettlement,
  LateToolCatalogSource,
  LateToolCatalogToolNames,
  LateToolCatalogWakeTurn,
  ResumablePendingToolItem,
  TokenLimitChoice,
  ToolUseItem,
} from '@/core/types';
import {
  buildUserMessageContentWithAttachedImageReminder,
  injectQueuedUserMessages,
} from '@/core/userMessageInjection';
import { getRuntimeAuthConfig } from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  buildMcpAuthRequiredServerNames,
  buildMcpReadinessRecoveryContext,
  computeMcpAuthStateFingerprint,
  planMcpAuthReminder,
} from '@/exec/mcpStatusHandler';
import {
  capOutputTokensToModelWindow,
  compactAfterContextLimit as compactConversation,
  estimateMessageInputTokens,
  isOverModelInputWindow,
  resolveSummarySuffixStart,
} from '@/hooks/compaction/CompactionManager';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import {
  isAnchoredAtLastMessage,
  persistSignatureRecoveryBoundary,
  serializeAndPersistForProviderSwitch,
  splitProviderSwitchHistoryForActiveTurn,
} from '@/hooks/compaction/providerSwitchUtils';
import { createSummarizer } from '@/hooks/compaction/Summarizer';
import { loadLastSummaryMetas } from '@/hooks/compaction/summaryMeta';
import type { LastSummaryMeta, SummarizeFn } from '@/hooks/compaction/types';
import {
  IDENTICAL_TOOL_CALL_NUDGE_THRESHOLD,
  MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS,
  MAX_CONSECUTIVE_IDENTICAL_WAIT_FOR_SCRIPT_CALLS,
  MAX_CONSECUTIVE_NO_OUTPUT_TURNS,
  MAX_OUTPUT_DEGENERATION_RESAMPLES_PER_RUN,
  TODO_COMPLETION_REMINDER,
  TODO_STALE_THRESHOLD,
  TODO_WRITE_NOT_CALLED_REMINDER,
  TODO_WRITE_NOT_CALLED_REMINDER_LEAD,
  TODO_WRITE_SUGGEST_THRESHOLD,
} from '@/hooks/constants';
import {
  AgentStatusState,
  HookEventName,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import { AgentAbortError, HookStopError } from '@/hooks/errors';
import { resolveSessionOutputStylePrompt } from '@/hooks/outputStyles';
import {
  AgentState,
  HistoryMessage,
  StateAction,
  ToolExecutionResult,
  ToolResultContent,
} from '@/hooks/types';
import { getI18n, loadLocale } from '@/i18n';
import { getManagedLlmProxyUrls } from '@/llm-proxy/utils';
import { isModelAllowed } from '@/models/availability';
import {
  getModelDisplayName,
  getTuiModelConfig,
  getTuiModelDisplayInfo,
} from '@/models/config';
import { getFactoryRouterCandidateInputWindows } from '@/models/factoryRouterAvailability';
import { buildCliModelRoutingDeps } from '@/models/modelRoutingDeps';
import { buildDeferredScriptToolReminder } from '@/repl/bridge';
import {
  formatRunningScriptsReminder,
  getScriptStoppedForDirectToolsNoticeText,
  scriptsSummarizedAway,
} from '@/repl/ScriptRunPolicy';
import { getScriptRunsIfStarted } from '@/repl/ScriptRuns';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import {
  getScriptToolsCalledDirectlyText,
  getToolExecutionModeTransitionText,
} from '@/repl/toolExecutionMode';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { formatRunningBackgroundExecutesReminder } from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import {
  getConversationStateManager,
  getResumablePendingToolItems,
} from '@/services/ConversationStateManager';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { announcedScriptToolDeclarations } from '@/services/deferredTools/reconstructLoadedTools';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { TokenLimitAction } from '@/services/enums';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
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
import type { ChatPrefixSnapshot } from '@/services/local-signals/types';
import {
  dispatchLocalSignalsSessionEnd,
  getLocalSignalsService,
} from '@/services/LocalSignalsService';
import { McpServiceEventType } from '@/services/mcp/enums';
import { getMcpServiceIfCreated } from '@/services/mcp/McpService';
import {
  convertStreamingBlocksToContentBlocks,
  getServedFallbackModelId,
} from '@/services/message-converters';
import { getActiveMigrationRecord } from '@/services/migration/store';
import { collectAndMarkNewWorkerHandoffs } from '@/services/mission/handoffs';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import {
  completeMissionAtOrchestratorTurnEnd,
  pauseMissionRunner,
} from '@/services/mission/missionRunnerOperations';
import { assertMissionV2Access } from '@/services/mission/missionV2Access';
import { getMissionPausedReminder } from '@/services/mission/prompts';
import {
  isDelegatedTurnExitSession,
  isMissionOrchestratorSession,
  isMissionWorkerSession,
} from '@/services/mission/sessionTags';
import type { ArtifactLayoutMarker } from '@/services/mission/types';
import { readMissionAgentRenameReminder } from '@/services/mission-v2/agentTitles';
import {
  omitsWorkstreamExtras,
  readHackbotLeadRosterReminder,
} from '@/services/mission-v2/profile';
import { takePendingPreCompactReminder } from '@/hooks/compaction/CompactionManager';
import {
  abortActiveModelInit,
  prewarmModelConnection,
} from '@/services/modelInit';
import { cancelPromptCachePromotion } from '@/services/promptCachePromotion';
import {
  getPermissionModeString,
  getSessionService,
} from '@/services/SessionService';
import { generateAndUpdateSessionTitle } from '@/services/SessionTitleGenerator';
import { getSettingsService } from '@/services/SettingsService';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import { findLatestSharedFolderNoticeKey } from '@/services/space-sync/guidance';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  formatActiveSubagentsReminder,
  markPendingCompactionRosterAnnouncement,
  readUnfinishedSubagents,
  takePendingCompactionRosterAnnouncement,
} from '@/services/task-invocations/compactionContext';
import { isNestedTaskAvailable } from '@/services/task-invocations/nestedTaskPolicy';
import {
  type BillingLimitsFetchResult,
  deriveOveragePreferenceStatus,
  fetchBillingLimitsRaw,
  handleTokenLimitAction,
} from '@/services/TokenLimitService';
import { DroidSession } from '@/services/types';
import {
  deriveAnnouncedSkillNames,
  extractSkillReminderNames,
  formatAvailableSkillsReminder,
  planSkillsAnnouncement,
} from '@/skills/availableSkillsReminder';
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
  AgentWrapUpStep,
  AgentTurnKind,
} from '@/telemetry/agent/enums';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { buildAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import { getDeferredToolsForSearch } from '@/tools/executors/client/tool-search-cli';
import { ImageAttachment } from '@/types/types';
import type {
  BatchToolConfirmationDetails,
  UserMessageContentBlock,
} from '@/types/types';
import {
  extractAgentErrorType,
  logAgentException,
} from '@/utils/agentErrorLogger';
import { classifyAgentTurnCompletionReason } from '@/utils/agentTurnCompletion';
import { selectByokErrorMessage } from '@/utils/byokErrorMessage';
import { validateByokProviderConfig } from '@/utils/byokValidation';
import { getVisibleAssistantText } from '@/utils/cleanMessage';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  STANDARD_RESTORE_BILLING_TIMEOUT_MS,
  UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT,
} from '@/utils/constants';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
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
} from '@/utils/dynamicContextDiscovery';
import {
  ghosttyProgressClear,
  ghosttyProgressMarkError,
  ghosttyProgressStartIndeterminate,
} from '@/utils/ghosttyProgress';
import {
  persistLlmOnlyReminder,
  persistSystem as persistSystemHelper,
} from '@/utils/messages/persistSystem';
import { resolveActiveSessionModel } from '@/utils/modelResolution';
import {
  resolveActiveModel,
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
import { maybeInjectUpgradeNudge } from '@/utils/stuckPhraseDetector';
import {
  formatBtwForkReminder,
  formatSoftwareFactoryCreationInterviewReminder,
  formatSoftwareFactorySavedDraftReminder,
  resolveSoftwareFactoryCreationInterviewScope,
  formatSystemReminder,
  formatWorkspaceStateReminder,
  getModelSwitchReminder,
  getSystemInfo,
  prefetchSystemInfo,
} from '@/utils/systemInfo';
import {
  formatIdeContextMessage,
  formatFileChangeReminder,
  formatCurrentDateReminder,
  formatWorktreeReminder,
  lastReminderTextMatching,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';
import { buildTaggedPathReminderBlocks } from '@/utils/tagged-files';
import { isTodoWriteEnabledForSession } from '@/utils/toolAvailability';
import type { DroidCoreOverageSnapshot } from '@/utils/types';
import { SystemInfo } from '@/utils/types';
import { deriveUiRenderCutoffMessageId } from '@/utils/uiRenderCutoff';
import { generateUUID } from '@/utils/uuid';

import type Anthropic from '@anthropic-ai/sdk';
import type { RefusalPin } from '@factory/common/session/settings';
import type {
  LlmClients,
  StreamingResult,
} from '@factory/droid-core/llms/client/types';
import type {
  SessionOrigin,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';

// ─── Utility functions (moved from useAgent.ts) ───────────────────────

/**
 * Skills-reminder bytes used for request-time re-attachment, frozen per
 * session and compaction summary so the synthesized copy stays prompt-cache
 * stable while the live listing drifts with session tags. Module scope
 * because a fresh AgentLoop instance is built for every turn.
 *
 * `announcedSkillNames` is the announced-skills ledger: derived from the
 * transcript once per session load (`undefined` until then), maintained
 * incrementally as baselines/deltas persist, and reset alongside the freeze
 * on a summary change so ordinary turns never re-scan the transcript.
 */
const reattachSkillsReminderFreezeBySession = new Map<
  string,
  {
    summaryId: string | null;
    text: string;
    announcedSkillNames?: Set<string> | null;
  }
>();

/** Clears the module-global freeze so it cannot leak between tests. */
export function resetSkillsReminderFreezeForTests(): void {
  reattachSkillsReminderFreezeBySession.clear();
}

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
 * After how many byte-identical turns of these tool calls the run stops, and
 * on which one the model is nudged to change course (never when undefined).
 */
function getIdenticalToolCallPolicy(toolUses: readonly { name: string }[]): {
  stopAt: number;
  nudgeAt: number | undefined;
} {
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
  toolUses: readonly { id: string; name: string }[],
  toolResults: readonly Pick<
    ToolExecutionResult,
    'toolUseId' | 'content' | 'isError'
  >[]
): string | null {
  try {
    const hash = createHash('sha256');
    const resultByToolUseId = new Map(
      toolResults.map((result) => [result.toolUseId, result])
    );
    for (const toolUse of toolUses) {
      const result = resultByToolUseId.get(toolUse.id);
      if (!result) {
        hash.update('missing;');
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

type UserMessageRunParams = {
  message: string;
  content?: UserMessageContentBlock[];
  images?: ImageAttachment[];
  additionalContentBlocks?: TextBlock[];
  files?: DocumentSource[];
  hookContext?: string;
  messageId?: string;
  providerRoutingTurnId?: string;
  requestId?: string;
  role?: string;
  visibility?: string;
  userMessageSource?: SessionOrigin;
  sender?: MessageSender;
  author?: MessageAuthor;
  outputFormat?: OutputFormat;
  structuredOutputObligation?: StructuredOutputObligation;
  /** Set when this turn is a tool-catalog wake continuing an earlier turn. */
  lateToolCatalogWake?: LateToolCatalogWakeTurn;
  /**
   * Carried by loop-generated continuations (stop hook, end-of-turn) so the
   * one tool-catalog request a user turn may earn is not re-earned by each
   * recursion of that same turn.
   */
  catalogContinuationSpent?: boolean;
};

type RunAgentMode =
  | { kind: AgentTurnKind.User; userMessageRun: UserMessageRunParams }
  | {
      kind: AgentTurnKind.Resume;
      pendingToolUseItems: ResumablePendingToolItem[];
      turnId?: string;
    };

function shouldGenerateAutomaticTitleForSubmittedMessage(params: {
  hasPriorVisibleUserMessage: boolean;
  role: string | undefined;
  visibility: string | undefined;
}): boolean {
  if (params.hasPriorVisibleUserMessage) {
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

function buildStaleTodoReminder(toolCallCount: number): string {
  return wrapInSystemReminder(
    `REMINDER: Your TodoWrite plan has open items but has not been updated in ${toolCallCount} tool calls. Update it to reflect current progress.`
  );
}

/**
 * Stable id for the active-subagents roster of one compaction, so the
 * persisted row identifies the compaction it belongs to.
 */
function activeSubagentsReminderMessageId(compactionSummaryId: string): string {
  return `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}active-subagents__${compactionSummaryId}`;
}

/** Stable id for the running-Scripts roster of one compaction. */
function runningScriptsReminderMessageId(compactionSummaryId: string): string {
  return `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}running-scripts__${compactionSummaryId}`;
}

/** Stable id for the running background Executes roster of one compaction. */
function backgroundExecutesReminderMessageId(
  compactionSummaryId: string
): string {
  return `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}background-executes__${compactionSummaryId}`;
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

  // ── Refs (replaces useRef) ──
  private cancellationPromiseRef: Promise<void> | null = null;

  // The session-wide Script interruption started by the latest stopAgent. The
  // cancelled turn awaits it before publishing the interrupt notice so a
  // detached run cancelled late still lands in the same notice.
  private scriptInterruptionRef: Promise<unknown> | null = null;

  private lastActiveFileRef: string | null = null;

  private compactionAbortRef: AbortController | null = null;

  private lastSummaryRef: LastSummaryMeta | undefined = undefined;

  private lastLlmSummaryRef: LastSummaryMeta | undefined = undefined;

  private thresholdCompactionSuppressionRef: {
    sessionId: string;
    modelId: string;
    limit: number;
  } | null = null;

  private runningRef = false;

  private _pendingSpecHandoff: ApprovedSpecNewSessionPayload | null = null;

  private stopHookActiveRef = false;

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

  // Set by the stopAgent() that ends the current turn and cleared at each
  // turn start. Unlike _isCancelling it stays set after stopAgent() settles,
  // so a wrap-up step that resumes later still sees the stop.
  private turnStopRequested = false;

  // Fingerprint of the MCP state behind the last completed mid-turn auth
  // plan. Consuming the dirty bit rebuilds the full MCP status snapshot
  // (settings reads, keychain calls) on the critical path, so an event burst
  // that nets out to the same state is skipped by comparing this first.
  private lastMcpAuthPlanFingerprint: string | null = null;

  // ── LLM streaming core (replaces useLLMStreaming) ──
  private llmClientsRef: { current: LlmClients } = {
    current: createLlmClients(),
  };

  private abortControllerRef: { current: AbortController | null } = {
    current: null,
  };

  private ideToolsRef: { current: Anthropic.Tool[] | null } = {
    current: null,
  };

  private systemPromptOverrideRef: { current: string | undefined };

  private isS3LoggingEnabledRef: { current: boolean } = { current: false };

  private llmCore: ReturnType<typeof createLLMStreamingCore>;

  // ── Tool executor (replaces useToolExecution) ──
  private toolExecutor: ToolExecutor;

  private structuredOutputObligation: StructuredOutputObligation | undefined;

  constructor(params: AgentLoopParams) {
    this.params = params;
    // Registered here because SessionService cannot import Local Signals
    // (it depends on SessionService); the listener set dedupes repeat loops.
    getSessionService().addSessionEndListener(dispatchLocalSignalsSessionEnd);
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
      ideToolsRef: this.ideToolsRef,
      getSystemPromptOverride: () => this.systemPromptOverrideRef.current,
      getOutputStylePrompt: () => resolveSessionOutputStylePrompt(),
      isS3LoggingEnabled: () => this.isS3LoggingEnabledRef.current,
      session: getSessionService(),
      settings: getSettingsService(),
      ide: { getIdeClient: () => self.params.getIdeClient?.() },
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

  // ── Param updates (for keeping in sync with React re-renders) ──

  updateParams(params: Partial<AgentLoopParams>): void {
    this.params = { ...this.params, ...params };

    // Unconditionally sync refs from merged params so explicit `undefined` clears them
    this.systemPromptOverrideRef.current = this.params.systemPromptOverride;

    // Update tool executor context with lazy ideClient getter

    const instance = this;
    this.toolExecutor.updateParams({
      updateToolResult: this.wrappedUpdateToolResult.bind(this),
      setToolError: this.wrappedSetToolError.bind(this),
      updateToolStatus: this.params.updateToolStatus,
      updateToolCallInput: this.params.updateToolCallInput,
      context: {
        ...this.params.toolExecutionContext,
        get ideClient() {
          return instance.params.getIdeClient?.();
        },
        get structuredOutputObligation() {
          return instance.structuredOutputObligation;
        },
      },
      updateAction: this.params.updateAction,
      getToolExecutions: this.params.getToolExecutions,
      onToolStreamingUpdate: emitToolStreamingUpdate,
      keypressCallbacks: this.params.keypressCallbacks,
    });

    // Update S3 logging flag from feature flag service
    this.isS3LoggingEnabledRef.current = getFlag(
      FactoryFeatureFlags.LogFailedLLMRequestsToS3
    );
  }

  // ── Initialize LLM clients (mirrors useLLMStreaming's client setup) ──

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
        organization: null,
        project: null,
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
    const isError = contentStr.startsWith(ERROR_PREFIX);

    this.params.updateToolResult(toolId, content, modelContent, respondedBy);

    if (sessionId) {
      const payload = {
        id: toolId,
        result: contentStr,
        isError,
        sessionId,
      };
      agentEventBus.emit(AgentEvent.ToolCallComplete, payload);

      // Emit individual tool result so the SessionStore updates incrementally.
      // Without this, tool completion only reaches the SessionStore when the
      // entire batch is persisted via appendMessage, causing all tool headers
      // to switch from shimmer (pending) to orange (complete) at once.
      // Pass the structured content so non-text blocks (e.g. generated
      // images) reach clients live instead of only after a session reload.
      // The payload stays byte for byte what persistence keeps: the tool's
      // content is what a person sees, and guidance for the model alone
      // travels beside it as `modelContent`, so no reader strips tags from it.
      this.emitIncrementalToolResult(
        toolId,
        content,
        isError,
        sessionId,
        respondedBy
      );
    }
  }

  private wrappedSetToolError(
    toolId: string,
    error: string,
    llmError?: string,
    respondedBy?: MessageAuthor
  ): void {
    const sessionId = getSessionService().getCurrentSessionId();

    this.params.setToolError(toolId, error, llmError, respondedBy);

    if (sessionId) {
      const errorContent = `${ERROR_PREFIX} ${error}`;
      const payload = {
        id: toolId,
        result: errorContent,
        isError: true,
        sessionId,
      };
      agentEventBus.emit(AgentEvent.ToolCallComplete, payload);

      this.emitIncrementalToolResult(
        toolId,
        errorContent,
        true,
        sessionId,
        respondedBy
      );
    }
  }

  /**
   * Emit an individual tool result so the SessionStore (and therefore the UI)
   * can update incrementally as each tool completes, rather than waiting for
   * the entire batch to be persisted via appendMessage.
   */
  private emitIncrementalToolResult(
    toolId: string,
    content: ToolResultContent,
    isError: boolean,
    sessionId: string,
    respondedBy?: MessageAuthor
  ): void {
    const toolMessageId = this.params.getLastToolMessageId();
    if (!toolMessageId) return;

    agentEventBus.emit(AgentEvent.ToolResult, {
      toolUseId: toolId,
      messageId: toolMessageId,
      content,
      isError,
      sessionId,
      ...(respondedBy && { respondedBy }),
    });
  }

  // ── Helper: persist a system message ──

  private persistSystem(
    text: string,
    visibility: MessageVisibility = MessageVisibility.Both
  ): HistoryMessage {
    return persistSystemHelper(this.params.updateAction, text, visibility);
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
   * Tell the model which Script runs the user's stop terminated. Runs the
   * model had released as running have no outer tool result left, so this
   * LLM-only notice is their terminal publication. A stop during tool
   * execution ends the turn without wasCancelled, so this runs on every turn
   * end and is a no-op when no run was interrupted.
   */
  private async publishScriptInterruptNotice(): Promise<void> {
    const sessionId = getSessionService().getCurrentSessionId();
    const scriptRuns = getScriptRunsIfStarted();
    if (!sessionId || !scriptRuns) return;
    try {
      await withTurnWrapUpStep({
        sessionId,
        step: AgentWrapUpStep.InterruptNotice,
        run: async () => {
          await this.scriptInterruptionRef;
          this.scriptInterruptionRef = null;
          await scriptRuns.publishInterruptNotice(sessionId, (text) =>
            this.persistSystem(text, MessageVisibility.LLMOnly)
          );
        },
      });
    } catch (error) {
      logWarn('[Agent] Failed to publish Script interrupt notice', {
        cause: error,
      });
    }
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
      await scriptRuns.interruptSession(sessionId);
      // The session flag, not the effective one: the mode is already direct,
      // yet Tasks the stopped runs launched under the flag keep running.
      await scriptRuns.publishInterruptNotice(
        sessionId,
        (text) => this.persistSystem(text, MessageVisibility.LLMOnly),
        (states) =>
          getScriptStoppedForDirectToolsNoticeText(
            states,
            getSessionService().getAllowSubagentsInScripts()
          )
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
    if (isDelegatedTurnExitSession(tags)) {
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

  async stopAgent(): Promise<void> {
    // Prevent duplicate cancellations
    if (this.cancellationPromiseRef) {
      logInfo(
        '[Agent] stopAgent already in progress, returning existing promise'
      );
      return this.cancellationPromiseRef;
    }

    const cancellationPromise = (async () => {
      try {
        this.setIsCancelling(true);
        this.turnStopRequested = true;
        logInfo('[Agent] stopAgent called');
        const stoppedSessionId = getSessionService().getCurrentSessionId();
        if (stoppedSessionId) {
          takeLateToolCatalogWake(stoppedSessionId);
        }
        this.llmCore.abortStreaming();
        // Abort any in-flight compaction summarization
        try {
          this.compactionAbortRef?.abort();
        } catch {
          logWarn('[Compaction] Failed to abort compaction summarization');
        }

        let committedToolIds: ReadonlySet<string> = new Set();
        try {
          committedToolIds = await this.toolExecutor.cancelAllTools();
        } catch (error) {
          logWarn('[Agent] Error cancelling tools', { cause: error });
        }

        // Script is a meta tool call, so a user stop also interrupts runs the
        // model already released as running; cancelAllTools only reaches the
        // one still observed by a foreground Script or WaitForScript call.
        const interruptedSessionId = getSessionService().getCurrentSessionId();
        const scriptRuns = getScriptRunsIfStarted();
        if (interruptedSessionId && scriptRuns) {
          const scriptInterruption = scriptRuns
            .interruptSession(interruptedSessionId)
            .catch((error) => {
              logWarn('[Agent] Error interrupting session Scripts', {
                cause: error,
              });
            });
          this.scriptInterruptionRef = scriptInterruption;
          await scriptInterruption;
        }

        ghosttyProgressMarkError();

        // Read after cancelAllTools on purpose: tools it cancelled settle
        // through the batch (which persists their cancelled results), so this
        // covers only pending tools the batch never owned.
        const pendingToolIds = this.params
          .getPendingToolIds()
          .filter((toolId) => !committedToolIds.has(toolId));

        if (pendingToolIds.length > 0) {
          pendingToolIds.forEach((toolId) => {
            this.wrappedSetToolError(
              toolId,
              TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT
            );
          });

          // Persist tool cancellation results so the daemon emits TOOL_RESULT
          // notifications to connected TUI clients via SessionService → MessageCreated.
          const toolResults = pendingToolIds.map((toolId) => ({
            type: MessageContentBlockType.ToolResult as const,
            toolUseId: toolId,
            content: `${ERROR_PREFIX} ${TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT}`,
            isError: true,
          }));
          // Client mirrors key this tool message on the in-memory id, so it
          // must be reused here.
          const toolResultMessage: FactoryDroidMessage = {
            id: this.params.getLastToolMessageId() || generateUUID(),
            role: MessageRole.Tool,
            content: toolResults,
            visibility: MessageVisibility.UserOnly,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          const sessionService = getSessionService();
          const sessionId = sessionService.getCurrentSessionId();
          void sessionService
            .appendMessage(toolResultMessage)
            .catch((error) => {
              logWarn('[Agent] Failed to persist cancelled tool results', {
                cause: error,
              });
            })
            .finally(() => {
              if (sessionId) {
                agentEventBus.emit(AgentEvent.ToolMessage, {
                  message: toolResultMessage,
                  sessionId,
                });
              }
            });

          this.params.updateAction({
            type: 'APPEND_TO_TOOL_RESULTS',
            content: REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT,
          });
        }
      } finally {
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
      this.stopAgent().finally(() => {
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
    this.setSummaryRefs(undefined, undefined);
  }

  /**
   * Single write path for the compaction summary refs. Also forwards the
   * anchor message ids to the ConversationStateManager, whose env-block
   * collapse must never drop an anchor: a dropped anchor forces the fail-open
   * keep-everything boundary in resolveSummarySuffixStart.
   */
  private setSummaryRefs(
    latest?: LastSummaryMeta,
    latestLlm?: LastSummaryMeta
  ): void {
    this.lastSummaryRef = latest;
    this.lastLlmSummaryRef = latestLlm;
    const conversationStateManager = getConversationStateManager();
    conversationStateManager.setProtectedMessageIds(
      [...new Set([latest?.anchorId, latestLlm?.anchorId])].filter(
        (id): id is string => id !== undefined
      )
    );
    // The summary attached to each request embeds its own environment
    // snapshot, superseding any older block still in retained history. Runs
    // after the protected ids above so anchors survive the collapse.
    if (latest?.systemInfo && latest.createdAt) {
      conversationStateManager.collapseSystemInfoBlocksSupersededBySummary(
        Date.parse(latest.createdAt)
      );
    }
  }

  /**
   * Announce the Task subagents the ledger still records as unfinished, the
   * background Execute commands still running whose completions the session
   * is owed, and the Script runs still evaluating whose calls precede the
   * boundary, before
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
      Date.now()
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
   * and compaction would keep only a fraction of the message. The notice
   * carries the message's request id so clients retire its pending row.
   * Returns the notice when refused.
   */
  private async refuseOversizedUserMessage(
    message: FactoryDroidMessage,
    requestId: string | undefined
  ): Promise<string | undefined> {
    if (!isVisibleUserMessage(message)) return undefined;
    const oversized = await this.findOversizedUserMessage(message);
    if (!oversized) return undefined;
    logWarn('[Agent] Refused a user message larger than the model window', {
      modelId: oversized.modelId,
      tokens: oversized.tokens,
      limit: oversized.limit,
    });
    const notice = getI18n().t('errors:agent.userMessageTooLarge', {
      tokens: oversized.tokens.toLocaleString(),
      model: getTuiModelDisplayInfo(oversized.modelId).displayName,
      limit: oversized.limit.toLocaleString(),
    });
    persistSystemHelper(
      this.params.updateAction,
      notice,
      MessageVisibility.UserOnly,
      requestId ? { requestId } : undefined
    );
    return notice;
  }

  /**
   * An Auto Model turn that has not routed yet admits a message every
   * candidate can hold and refuses one none can. Anything between routes the
   * turn first, with the message in the history the classifier reads, so the
   * check reads the model the turn will use.
   */
  private async findOversizedUserMessage(
    message: FactoryDroidMessage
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
    if (!(await this.primeRouterWithMessage(message))) return undefined;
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
      const sessionService = getSessionService();
      const { latest, latestLlm } = await loadLastSummaryMetas(
        sessionService,
        session.id
      );
      this.setSummaryRefs(latest, latestLlm);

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
          executionStartTime: Date.now(),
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

  /**
   * Run a batch of tool_use items and persist the resulting tool-result message.
   * Used both by the normal agent loop iteration and by the resume-after-interrupt
   * path, so that both flows share identical state transitions and persistence.
   */
  private async executeToolsAndPersist(
    toolUses: ToolUseItem[],
    assistantMessageId: string,
    sessionId: string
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
        executionStartTime: Date.now(),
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
        scriptToolsCalledDirectly,
      } = await this.toolExecutor.executeTools(
        toolUses,
        assistantMessageId,
        publication.signal
      );

      if (this.structuredOutputObligation?.hasExceededCorrectionBudget()) {
        throw new StructuredOutputError({
          code: StructuredOutputErrorCode.SchemaValidationFailed,
          message:
            'StructuredOutput did not satisfy the configured schema after repeated correction attempts.',
        });
      }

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

      let toolResultPersisted = false;
      try {
        await getSessionService().appendMessage(toolResultMessage, {
          compactionSummaryId: this.lastSummaryRef?.id,
        });
        toolResultPersisted = true;
      } catch (error) {
        logException(error, '[Agent] Failed to persist tool results');
      } finally {
        agentEventBus.emit(AgentEvent.ToolMessage, {
          message: toolResultMessage,
          sessionId,
        });
        publicationFinished = true;
      }

      // Persisted right behind the tool results so the model reads the
      // correction next to the direct calls it made.
      if (toolResultPersisted && scriptToolsCalledDirectly?.length) {
        await persistLlmOnlyReminder(
          this.params.updateAction,
          wrapInSystemReminder(
            getScriptToolsCalledDirectlyText(scriptToolsCalledDirectly)
          ),
          { compactionSummaryId: this.lastSummaryRef?.id }
        );
      }

      const pluginSetupReminder = toolResultPersisted
        ? preparePluginSetupReminder()
        : '';
      if (toolResultPersisted) {
        const preparedReminder = await prepareDynamicDiscoveryReminder();
        if (preparedReminder) {
          const persisted = await persistLlmOnlyReminder(
            this.params.updateAction,
            preparedReminder.text,
            {
              compactionSummaryId: this.lastSummaryRef?.id,
            }
          );
          if (persisted) {
            acknowledgeDynamicDiscoveryReminder(sessionId, preparedReminder);
          }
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

      const retractedMessageId =
        this.params.discardInFlightAssistantMessage?.();
      const sessionId = getSessionService().getCurrentSessionId();
      if (retractedMessageId && sessionId) {
        agentEventBus.emit(AgentEvent.AssistantMessageRetracted, {
          messageId: retractedMessageId,
          sessionId,
        });
      }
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
  async runAgentWithUserMessage(
    params: UserMessageRunParams
  ): Promise<boolean> {
    try {
      return await this.runAgentInternal({
        kind: AgentTurnKind.User,
        userMessageRun: params,
      });
    } finally {
      this.llmCore.clearPendingAbort();
    }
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

    logInfo('[Agent] Refusal retry succeeded on another model', {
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
        { compactionSummaryId: this.lastSummaryRef?.id }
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
  async resumeLoop(turnId?: string): Promise<boolean> {
    try {
      const { items, nonResumable } = getResumablePendingToolItems(
        this.params,
        this.isSubagentSession()
      );

      if (nonResumable.length > 0) {
        logInfo(
          '[Agent] Leaving non-resumable orphan tool_uses in Pending state on resume',
          {
            count: nonResumable.length,
            toolIds: nonResumable.map((t) => t.name),
          }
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
      });
    } finally {
      this.llmCore.clearPendingAbort();
    }
  }

  // Shared loop used by user-message and resume entry points.
  // Private so callers must go through runAgentWithUserMessage() or resumeLoop()
  // and cannot accidentally trigger a resume by calling a no-arg public method.
  private async runAgentInternal(mode: RunAgentMode): Promise<boolean> {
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
    let userMessageSource = userMessageRun?.userMessageSource;
    const sessionService = getSessionService();
    // A model-only delivery already in the transcript is never appended
    // twice. Its delivery turn's durable outcome is the one record that a turn
    // served it: with that outcome the turn ends here; without it the turn
    // runs on the history that holds it, since no record shows that a model
    // request read it. A visible message is still run: the user is owed an
    // answer to it.
    const redeliveredMessageId =
      visibility === MessageVisibility.LLMOnly &&
      userMessageRun?.messageId !== undefined &&
      sessionService.hasPersistedMessage(userMessageRun.messageId)
        ? userMessageRun.messageId
        : undefined;
    if (
      redeliveredMessageId !== undefined &&
      (await sessionService.hasAgentTurnOutcome({
        turnId: redeliveredMessageId,
      }))
    ) {
      return true;
    }
    // Resume runs skip user-message insertion to preserve tool_use/tool_result pairing.
    const skipUserMessageInsertion =
      mode.kind === AgentTurnKind.Resume || redeliveredMessageId !== undefined;
    const preparedUserMessage =
      userMessageRun && !skipUserMessageInsertion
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

    if (this.runningRef) {
      logException(
        new MetaError('Concurrent runAgent invocation prevented'),
        '[Agent] runAgent called while another run is in-flight'
      );
      return false;
    }
    this.turnStopRequested = false;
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
      return false;
    }
    if (currentSessionIdAtStart) {
      takeLateToolCatalogWake(currentSessionIdAtStart);
    }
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
        const missionPolicy =
          getSettingsService().getSettings().general?.missionPolicy;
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
          return false;
        }
      }
    }

    if (hasMissionV2SessionTag(getSessionService().getCurrentSessionTags())) {
      try {
        assertMissionV2Access();
      } catch (error) {
        logWarn('[Agent] Missions 2.0 turn rejected', { cause: error });
        this.persistSystem(
          error instanceof Error
            ? error.message
            : 'Workstream access could not be verified. Try again.',
          MessageVisibility.UserOnly
        );
        return false;
      }
    }

    this.runningRef = true;
    this.ensureMcpAuthReminderWatcher();
    // Every catalog and skills read below, including the ones droid-core makes
    // per request, joins this turn's context; an eager initialize build is
    // adopted here rather than rebuilt.
    openTurnToolContext(logicalTurnId ?? generateUUID());

    getSessionService().syncDroidStatusToCloud(
      DroidExecutionStatus.Running,
      process.pid
    );

    const telemetryClient = CliTelemetryClient.getInstance();

    // Initialize LLM clients before each run
    const isInitialized = this.initializeLLMClients();
    // Update S3 logging flag
    this.isS3LoggingEnabledRef.current = getFlag(
      FactoryFeatureFlags.LogFailedLLMRequestsToS3
    );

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
          return true;
        }
      }
    }

    const oversizedMessageNotice =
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
        requestId
      ));
    if (oversizedMessageNotice) {
      this.setState((prev) => ({
        ...prev,
        error: oversizedMessageNotice,
        errorCompletionReason: AgentTurnCompletionReason.PromptRejected,
      }));
      this.setAgentIdle();
      telemetryClient.setModelId(null);
      this.runningRef = false;
      return true;
    }

    this.setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        state: AgentStatusState.Thinking,
        toolUseCount: 0,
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
    let failedCompaction: { error: unknown; isCustom: boolean } | undefined;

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
    // declines there can't loop. Set to the model the retry must run on.
    let hasAttemptedRefusalRetry = false;
    let refusalRetryModelOverride: string | null = null;
    let refusalRetryFromModel: string | null = null;
    // Held in memory for the single retry that redeems it, never persisted.
    let refusalRetryCreditToken: string | undefined;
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
    let queuedEndOfLoopMessage: UserMessageRunParams | null = null;
    let endOfTurnContinuationText: string | null = null;
    let endOfTurnContinuationError: Error | undefined;
    // Bound once the loop body defines it; a turn that fails before then
    // has nothing queued to fold in.
    let injectQueuedUserMessagesAtTurnEnd: (() => Promise<boolean>) | undefined;
    let missionWrapUpFailure: { error: unknown } | undefined;
    let shouldSkipEndOfLoopQueueDrain = false;
    let todoCompletionReminderSent = false;
    // Latched once the suggestion lands, from either the turn-start check or
    // the mid-turn one, so a burst of tool calls cannot nudge repeatedly.
    let todoSuggestionSent = false;
    // The stale-plan reminder follows the same one-shot rule. Without this
    // latch, every tool batch after the threshold would append another copy.
    let todoStaleReminderSent = false;
    let consecutiveNoOutputTurns = 0;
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
      (userMessageRun?.catalogContinuationSpent ?? false) ||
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

    const settingsService = getSettingsService();
    const _settings = settingsService.getSettings();
    const agentRunStartTime = Date.now();

    const wrapUpTurn = async (): Promise<void> => {
      const wrapUpSpan = startTurnWrapUp(turnSessionId);
      try {
        if (wasCancelled) {
          progressOutcome = AgentPhaseOutcome.Cancelled;
        }

        Metrics.addToCounter(Metric.AGENT_PROGRESS_COUNT, 1, {
          outcome: progressOutcome || undefined,
          isSpecMode,
          modelId: modelSetting,
          modelProvider: provider,
          reasoningEffort,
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
        await this.publishScriptInterruptNotice();

        // Completion sounds are owned by the TUI parent, which subscribes to
        // this turn's AGENT_TURN_COMPLETED notification (app.tsx). Playing here
        // too would double-fire whenever the agent loop runs in a process with
        // a registered sound callback.

        // Execute end-of-turn hooks. Cancelled turns emit an informational
        // idle_prompt Notification rather than Stop hooks, whose block/continue
        // control flow would override an explicit user cancellation. The
        // Notification is fired without awaiting so a slow hook cannot delay
        // the TUI's return to idle after Esc.
        {
          const currentSessionId = getSessionService().getCurrentSessionId();
          if (currentSessionId && wasCancelled) {
            await withTurnWrapUpStep({
              sessionId: turnSessionId,
              step: AgentWrapUpStep.NotificationStart,
              run: async () => {
                let notifyHookStarted: () => void = () => undefined;
                const hookStarted = new Promise<void>((resolve) => {
                  notifyHookStarted = resolve;
                });
                void emitNotificationHook({
                  message: 'Agent stopped by user and is waiting for input',
                  notificationType: 'idle_prompt',
                  sessionId: currentSessionId,
                  messageId,
                  updateAction: this.params.updateAction,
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
                  const currentMode =
                    getSessionService().getCurrentAutonomyMode();
                  const transcriptPath =
                    getSessionService().getSessionTranscriptPath() || '';
                  const executionTime = this._state.status.executionStartTime
                    ? Date.now() - this._state.status.executionStartTime
                    : 0;
                  const toolCount = this._state.status.toolUseCount || 0;
                  const stopParentMessageId =
                    getSessionService().getParentMessageId() ?? undefined;

                  const hookResults = await executeHooksWithDisplay(
                    HookEventName.Stop,
                    {
                      session_id: currentSessionId,
                      transcript_path: transcriptPath,
                      cwd: getAgentWorkingDirectory(),
                      permission_mode: getPermissionModeString(currentMode),
                      hook_event_name: HookEventName.Stop,
                      message_id: stopParentMessageId,
                      stop_hook_active: this.stopHookActiveRef,
                      tool_execution_count: toolCount,
                      elapsed_time: executionTime,
                    },
                    undefined,
                    {
                      updateAction: this.params.updateAction,
                      sessionId: currentSessionId,
                    }
                  );

                  const stopResult = hookResults.find(
                    (r) => r.continue === false
                  );
                  if (stopResult) {
                    shouldSkipEndOfLoopQueueDrain = true;
                    const reason =
                      stopResult.stopReason || 'Hook requested immediate stop';
                    this.params.addMessage(
                      MessageRole.System,
                      getI18n().t('commands:slashMessages.stopHook', {
                        reason,
                      }),
                      { visibility: MessageVisibility.UserOnly }
                    );
                  }

                  const systemMsgResult = hookResults.find(
                    (r) => r.systemMessage
                  );
                  if (systemMsgResult) {
                    this.params.addMessage(
                      MessageRole.System,
                      getI18n().t('common:appMessages.hookMessage', {
                        message: systemMsgResult.systemMessage,
                      }),
                      { visibility: MessageVisibility.UserOnly }
                    );
                  }

                  const abortResult = hookResults.find((r) => r.exitCode === 3);
                  if (abortResult) {
                    shouldSkipEndOfLoopQueueDrain = true;
                    const errorMsg =
                      abortResult.stderr || 'Agent aborted by Stop hook';
                    this.params.addMessage(
                      MessageRole.System,
                      getI18n().t('commands:slashMessages.agentAborted', {
                        message: errorMsg,
                      }),
                      { visibility: MessageVisibility.UserOnly }
                    );
                  }

                  const blockDecisionResult = hookResults.find(
                    (r) => r.decision === 'block'
                  );
                  if (blockDecisionResult && blockDecisionResult.reason) {
                    shouldContinueFromStopHook = true;
                    stopHookReasonToInject = blockDecisionResult.reason;
                    logInfo('[Agent] Stop hook blocking with decision: block');
                  }

                  if (!blockDecisionResult) {
                    const exitCode2Result = hookResults.find(
                      (r) => r.exitCode === 2
                    );
                    if (exitCode2Result) {
                      shouldContinueFromStopHook = true;
                      stopHookReasonToInject =
                        exitCode2Result.stderr ||
                        'Stop hook requested continuation';
                      logInfo('[Agent] Stop hook blocking with exit code 2');
                    }
                  }

                  const errorResult = hookResults.find((r) => r.exitCode === 1);
                  if (errorResult && errorResult.stderr) {
                    this.params.addMessage(
                      MessageRole.System,
                      getI18n().t('common:appMessages.stopHookWarning', {
                        stderr: errorResult.stderr,
                      }),
                      { visibility: MessageVisibility.UserOnly }
                    );
                  }
                },
              });
            } catch (error) {
              logException(
                error,
                '[Agent] Failed to execute end-of-turn hooks'
              );
            }
          }
          if (wasCancelled) {
            this.persistSystem(
              REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT,
              MessageVisibility.LLMOnly
            );
          }
        }

        if (
          !wasCancelled &&
          !shouldSkipEndOfLoopQueueDrain &&
          !shouldContinueFromStopHook &&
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
            queuedEndOfLoopMessage = {
              message: queuedMessage.text,
              content: queuedMessage.content,
              images: queuedMessage.images,
              files: queuedMessage.files,
              outputFormat: queuedMessage.outputFormat,
              messageId: queuedMessage.messageId,
              role: queuedMessage.role,
              visibility: queuedMessage.visibility,
              requestId: queuedMessage.requestId,
              userMessageSource: queuedMessage.userMessageSource,
              sender: queuedMessage.sender,
              author: queuedMessage.author,
            };
          }
        }

        if (
          progressOutcome === AgentPhaseOutcome.Success &&
          !wasCancelled &&
          !shouldSkipEndOfLoopQueueDrain &&
          !shouldContinueFromStopHook &&
          !queuedEndOfLoopMessage &&
          this.params.getEndOfTurnContinuationMessage
        ) {
          try {
            for (;;) {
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
            // The continuation decides whether the turn may end; a failure
            // here (missing structured output, Script runs lost at the cap)
            // is the turn's terminal error, not a reason to go idle as if
            // the turn had succeeded.
            wrapUpSpan.end({ error, outcome: AgentPhaseOutcome.Error });
            endOfTurnContinuationError =
              error instanceof Error
                ? error
                : new MetaError('End-of-turn continuation failed', {
                    cause: error,
                  });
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
            !shouldSkipEndOfLoopQueueDrain &&
            !catalogFollowUpSpent &&
            turnSessionId !== undefined &&
            logicalTurnId !== undefined
          ) {
            const idleWake = {
              sessionId: turnSessionId,
              turnId: logicalTurnId,
              ...(providerRoutingTurnId !== logicalTurnId
                ? { providerRoutingTurnId }
                : {}),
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
                  executionStartTime: undefined,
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
            isMissionOrchestratorSession(sessionService.getCurrentSessionTags())
          ) {
            try {
              await withTurnWrapUpStep({
                sessionId: turnSessionId,
                step: AgentWrapUpStep.MissionCompletion,
                run: completeMissionAtOrchestratorTurnEnd,
              });
            } catch (error) {
              wrapUpSpan.end({ error, outcome: AgentPhaseOutcome.Error });
              missionWrapUpFailure = { error };
            }
          }
        }
      } catch (error) {
        wrapUpSpan.end({
          error,
          outcome: isAbortError(error)
            ? AgentPhaseOutcome.Cancelled
            : AgentPhaseOutcome.Error,
        });
        throw error;
      } finally {
        wrapUpSpan.end({ outcome: progressOutcome ?? undefined });
      }
    };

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

      // The in-memory history is not the whole transcript: a resume loaded
      // with compaction truncation starts at a compaction anchor, and the
      // stretch after it can be all tool results and hidden notices with the
      // user's prompts compacted away before it. That history cannot vouch
      // for the user having spoken; the truncation itself can, since a
      // compaction only ever follows a completed turn.
      const hasPriorVisibleUserMessage =
        sessionService.isHistoryTruncatedAtCompaction() ||
        hasVisibleUserMessage(this.params.getRawConversationHistory());
      // A notice recorded ahead of the first prompt leaves the conversation
      // non-empty without anyone having taken a turn, so the turn that prompt
      // starts is still the session's first.
      const isFirstMessage =
        this.params.isConversationEmpty() || !hasPriorVisibleUserMessage;

      let sessionId = sessionService.getCurrentSessionId();
      if (!sessionId) {
        sessionId = await sessionService.createNewSession({
          firstUserMessage: message,
        });
        if (shouldPrewarmConnection) prewarmModelConnection(modelSetting);
      }
      turnSessionId = sessionId;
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

      // Refresh latest compaction summary
      try {
        const { latest, latestLlm } = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.Summary,
          run: () => loadLastSummaryMetas(sessionService, sessionId),
        });
        this.setSummaryRefs(latest, latestLlm);
      } catch {
        // ignore
      }

      const batchActions: StateAction[] = [];

      const resolvedIdeState = this.params.getIdeState?.();

      const hasRealSelection =
        resolvedIdeState?.activeFileSelection != null &&
        resolvedIdeState.activeFileSelection.selectedText.length > 0;
      const shouldIncludeIdeContext =
        resolvedIdeState?.activeFile &&
        (resolvedIdeState.activeFile.path !== this.lastActiveFileRef ||
          hasRealSelection);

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
      const userMessageContent: ContentBlock[] = [];
      const volatileContextBlocks: ContentBlock[] = [];

      // Resume runs discard the assembled context message (no user message is
      // appended), so consuming these one-shot flags there would silently
      // swallow a pending env refresh; leave them for the next real turn.
      const isSessionResume = skipUserMessageInsertion
        ? false
        : sessionService.checkAndClearWasSessionResumed();
      const needsSystemInfoRefresh = skipUserMessageInsertion
        ? false
        : sessionService.checkAndClearSystemInfoRefreshNeeded();
      const llmHistoryForReminders = this.params.getConversationHistory();
      const canonicalHistory = this.params.getRawConversationHistory();
      const currentSessionTags = sessionService.getCurrentSessionTags();
      const isSubagent = this.isSubagentSession();
      const isTodoNudgeExempt = isExemptFromTodoNudges(currentSessionTags);
      const todoWriteEnabled = isTodoWriteEnabledForSession(currentSessionTags);
      let currentDeferredToolsReminder = '';
      let currentSkillsReminder = '';
      const specModeExitReminder = wrapInSystemReminder(
        SPEC_MODE_EXITED_REMINDER
      );
      let currentSpecModeReminder = historyContainsReminderAfterSummary(
        llmHistoryForReminders,
        specModeExitReminder,
        this.lastSummaryRef
      )
        ? specModeExitReminder
        : '';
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
        let correctingStaleReminder = false;
        while (true) {
          const specModeActive =
            sessionService.isSpecMode() && !sessionService.isMissionMode();
          const entered = sessionService.hasPendingSpecModeReminder();
          const exited = sessionService.hasPendingSpecModeExitReminder();
          currentSpecModeReminder = specModeActive
            ? resolveCurrentSpecModeReminder()
            : exited ||
                correctingStaleReminder ||
                currentSpecModeReminder === specModeExitReminder
              ? specModeExitReminder
              : '';
          if (
            !currentSpecModeReminder ||
            (!correctingStaleReminder &&
              !entered &&
              !exited &&
              historyContainsReminderAfterSummary(
                this.params.getConversationHistory(),
                currentSpecModeReminder,
                this.lastSummaryRef
              ))
          ) {
            return;
          }

          const persisted = await persistLlmOnlyReminder(
            this.params.updateAction,
            currentSpecModeReminder,
            { compactionSummaryId: this.lastSummaryRef?.id }
          );
          if (!persisted) return;

          const latestSpecModeActive =
            sessionService.isSpecMode() && !sessionService.isMissionMode();
          if (latestSpecModeActive !== specModeActive) {
            correctingStaleReminder = true;
            continue;
          }

          if (entered) sessionService.checkAndClearPendingSpecModeReminder();
          if (exited) sessionService.checkAndClearPendingSpecModeExitReminder();
          return;
        }
      };

      const persistBtwForkReminder = async (): Promise<boolean> => {
        const reminder = formatBtwForkReminder(
          sessionService.getCurrentSessionTags()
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

      // Post-summary slice of the transcript: state-diffing reminder logic
      // (catalog deltas, MCP auth) compares against this slice
      // so state swallowed by compaction is re-announced.
      const retainedHistoryForReminders = llmHistoryForReminders.slice(
        resolveSummarySuffixStart(llmHistoryForReminders, this.lastSummaryRef)
      );

      try {
        // Rebuilds the loaded-deferred-tools set from the raw transcript
        // (the LLM projection drops the visibility that proves a bindings
        // reminder is CLI-authored) and the reminder from one catalog build;
        // persisted once into history, append-only and byte-stable as tools
        // load. Mid-session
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
          run: () =>
            prepareDeferredToolsForTurn(
              canonicalHistory,
              sessionId,
              catalogTurnId
            ),
        });
        currentDeferredToolsReminder = preparedDeferredTools.reminder;
        offeredToolNames = preparedDeferredTools.offeredToolNames;
        const announcement = this.planCatalogAnnouncement(
          retainedHistoryForReminders,
          preparedDeferredTools
        );
        if (announcement !== null) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: announcement,
          });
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
        }
      } catch (error) {
        logWarn('[Agent] Failed to build MCP auth reminder', {
          errorMessage:
            error instanceof Error ? error.message : 'Unknown error',
        });
      }

      stableContextBlocks.push(
        ...(await buildMcpReadinessRecoveryContext({
          sessionId,
          getRawHistory: () => this.params.getRawConversationHistory(),
          getSummaryAnchor: () => this.lastSummaryRef,
        }))
      );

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

      let availableSkillsForReminder: Skill[] = [];
      const skillsWorkingTokenLimit =
        getSettingsService().getCompactionTokenLimitForModel(modelSetting);
      try {
        availableSkillsForReminder = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.Skills,
          run: () =>
            getAdvertisableSkills({
              sessionId,
              compactionId: this.lastSummaryRef?.id,
            }),
        });
        currentSkillsReminder = formatAvailableSkillsReminder(
          availableSkillsForReminder,
          {
            workingTokenLimit: skillsWorkingTokenLimit,
            priority: skillReminderPriority,
          }
        );
      } catch (error) {
        logWarn('[Agent] Failed to build skills reminder', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }

      // The re-attached copy is synthesized per request (never persisted), so
      // its bytes must not drift with session tags mid-generation or every
      // post-compaction request would rewrite the cached prefix. Freeze the
      // text per session and compaction summary (module scope: a fresh AgentLoop
      // is built per turn); changed listings still go out append-only via the
      // first-message/resume/refresh baseline or the mid-session delta below.
      const skillsFreezeSessionId = sessionService.getCurrentSessionId() ?? '';
      const skillsFreezeSummaryId = this.lastSummaryRef?.id ?? null;
      const existingSkillsFreeze = reattachSkillsReminderFreezeBySession.get(
        skillsFreezeSessionId
      );
      if (
        !existingSkillsFreeze ||
        existingSkillsFreeze.summaryId !== skillsFreezeSummaryId
      ) {
        reattachSkillsReminderFreezeBySession.set(skillsFreezeSessionId, {
          summaryId: skillsFreezeSummaryId,
          text: currentSkillsReminder,
          // On a summary change the retained slice restarts at the new
          // summary, so the replay-equivalent ledger is exactly the newly
          // frozen listing. On first sight of a session leave it unset; the
          // one transcript derivation happens lazily below.
          announcedSkillNames: existingSkillsFreeze
            ? currentSkillsReminder
              ? extractSkillReminderNames(currentSkillsReminder)
              : null
            : undefined,
        });
      }
      const skillsSessionState = reattachSkillsReminderFreezeBySession.get(
        skillsFreezeSessionId
      );
      // Resume/refresh is an explicit skills-baseline boundary. Refresh the
      // frozen reattachment copy so request assembly replaces an obsolete
      // listing instead of discarding the newly persisted baseline in favor
      // of the stale one.
      if (
        (isFirstMessage || isSessionResume || needsSystemInfoRefresh) &&
        skillsSessionState &&
        skillsSessionState.text !== currentSkillsReminder
      ) {
        skillsSessionState.text = currentSkillsReminder;
        skillsSessionState.announcedSkillNames = currentSkillsReminder
          ? extractSkillReminderNames(currentSkillsReminder)
          : null;
      }
      const skillsReminderForReattach =
        skillsSessionState?.text ?? currentSkillsReminder;

      // The ledger only advances when the assembled context message actually
      // persists: resume-mode runs discard it, so advancing there would
      // silently swallow the announcement it planned.
      const persistAnnouncedSkillNames = (announced: Set<string>): void => {
        if (!skipUserMessageInsertion && skillsSessionState) {
          skillsSessionState.announcedSkillNames = announced;
        }
      };

      if (isFirstMessage || isSessionResume || needsSystemInfoRefresh) {
        if (
          currentSkillsReminder &&
          !llmHistoryForReminders.some((msg) =>
            messageContainsText(msg, currentSkillsReminder)
          )
        ) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: currentSkillsReminder,
          });
          persistAnnouncedSkillNames(
            extractSkillReminderNames(currentSkillsReminder)
          );
        }
      } else {
        // Mid-session skills growth (a plugin installed, a skill file added)
        // is announced as an append-only delta against the announced-skills
        // ledger, never by rewriting the baseline, keeping the cached prefix
        // byte-stable. The ledger is derived from the transcript at most once
        // per session load (seeded with the frozen re-attach copy so a
        // compaction-dropped baseline does not re-announce the whole
        // listing); every later turn reads and advances it in memory.
        let announcedSkillNames = skillsSessionState?.announcedSkillNames;
        if (announcedSkillNames === undefined) {
          announcedSkillNames = deriveAnnouncedSkillNames({
            retainedHistory: retainedHistoryForReminders,
            reattachedBaselineText: skillsReminderForReattach,
          });
          if (skillsSessionState) {
            skillsSessionState.announcedSkillNames = announcedSkillNames;
          }
        }
        const skillsAnnouncement = planSkillsAnnouncement({
          announcedSkillNames,
          currentSkills: availableSkillsForReminder,
          currentReminder: currentSkillsReminder,
          workingTokenLimit: skillsWorkingTokenLimit,
          priority: skillReminderPriority,
        });
        if (skillsAnnouncement.kind !== 'none') {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: skillsAnnouncement.text,
          });
          const announcedByBlock = extractSkillReminderNames(
            skillsAnnouncement.text
          );
          persistAnnouncedSkillNames(
            skillsAnnouncement.kind === 'full'
              ? announcedByBlock
              : new Set([...(announcedSkillNames ?? []), ...announcedByBlock])
          );
        }
      }

      if (!skipUserMessageInsertion) {
        try {
          preparedTurnDynamicDiscoveryReminder =
            await prepareDynamicDiscoveryReminder();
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

      // Built once per turn when Task can be used so it can be both announced
      // at turn start and re-attached after compaction drops it: the Task tool
      // relies on this reminder for the set of valid subagent_type names.
      const taskCatalogAvailable = !isSubagent || isNestedTaskAvailable();
      let subagentsReminderForReattach = '';
      if (taskCatalogAvailable) {
        try {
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
        } catch (error) {
          logWarn('[Agent] Failed to build subagents reminder', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      if (
        taskCatalogAvailable &&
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

      // The environment block is snapshotted only where the prompt cache is
      // already cold or broken: first message, /cwd change, provider switch.
      // Resume and same-provider model changes deliberately do NOT
      // re-snapshot; that would spend a full prefix invalidation on
      // live-state lines the model can rediscover, and compaction/provider
      // switch summaries embed a fresh block anyway — which also covers a
      // /compact handoff's first turn, so appending another here would put
      // two same-turn environment blocks in front of the model.
      const summaryEmbedsEnvironment = Boolean(this.lastSummaryRef?.systemInfo);
      if (
        (isFirstMessage && !summaryEmbedsEnvironment) ||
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
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: formatSystemReminder(systemInfo, {
              modelName,
              sessionTags: sessionService.getCurrentSessionTags(),
              sessionOrigin: sessionService.getCurrentSessionOrigin(),
              includeVolatileState: false,
            }),
          });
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
            text: wrapInSystemReminder(
              TODO_WRITE_NOT_CALLED_REMINDER[getEffectiveToolExecutionMode()]
            ),
          });
          // Resume runs discard the context message, so the nudge is not
          // actually delivered there; leave the latch unset so the mid-turn
          // gate can still fire during the resumed turn.
          todoSuggestionSent = !skipUserMessageInsertion;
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
          todoStaleReminderSent = !skipUserMessageInsertion;
        }
      }

      if (shouldIncludeIdeContext && resolvedIdeState?.activeFile) {
        this.lastActiveFileRef = resolvedIdeState.activeFile.path;
        const ideContextMessage = formatIdeContextMessage(
          resolvedIdeState.activeFile,
          resolvedIdeState.activeFileSelection
        );
        // The opened-file path is per-session, per-focus-switch state. Prepend
        // it to the actual user turn so the first-context endpoint remains on
        // the workspace-state reminder instead of caching IDE state.
        userMessageContent.push({
          type: MessageContentBlockType.Text,
          text: wrapInSystemReminder(`\n${ideContextMessage}\n`),
        });
      }

      try {
        const fileChangeReminder = await withTurnInitializationStep({
          sessionId,
          step: AgentInitializationStep.FileChanges,
          run: formatFileChangeReminder,
        });
        if (fileChangeReminder) {
          stableContextBlocks.push({
            type: MessageContentBlockType.Text,
            text: wrapInSystemReminder(`\n${fileChangeReminder}\n`),
          });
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

      let missionFileServiceForNotice:
        | ReturnType<typeof getMissionFileService>
        | undefined;
      let pendingCanonicalArtifactLayoutNotice: ArtifactLayoutMarker | null =
        null;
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
          missionFileServiceForNotice = missionFileService;

          if (mode.kind === AgentTurnKind.User) {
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
            pendingCanonicalArtifactLayoutNotice =
              await missionFileService.getPendingCanonicalArtifactLayoutNotice();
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
            const rawHistory = this.params.getConversationHistory();
            if (wasLastStartMissionRunCancelled(rawHistory)) {
              try {
                const [state, interruptedWorkerSessionId, handoffResult] =
                  await Promise.all([
                    missionFileService.readState(),
                    missionFileService.getInterruptedWorkerSessionId(),
                    collectAndMarkNewWorkerHandoffs({ missionFileService }),
                  ]);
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
      const contextMessageId =
        contextMessageContent.length > 0
          ? `${CONTEXT_MESSAGE_ID_PREFIX}${userMessageId}`
          : undefined;

      const creationInterview = resolveSoftwareFactoryCreationInterviewScope(
        sessionService.getCurrentSessionTags(),
        sessionId
      );
      if (
        creationInterview &&
        !skipUserMessageInsertion &&
        isVisibleUserMessage({ role: role ?? MessageRole.User, visibility }) &&
        !sessionService.hasPersistedMessage(
          `sf-creation-intro-${creationInterview.requestId}`
        )
      ) {
        const sessionPath = sessionService.getSessionTranscriptPath();
        if (!sessionPath) {
          throw new MetaError('Session transcript is required for creation');
        }
        // A request-addressed append survives retries, reloads, and compaction.
        // Persist before adding the goal, and never recreate compacted intros.
        const introId = `sf-creation-intro-${creationInterview.requestId}`;
        const result = await sessionService.appendMessageToSession(
          {
            id: introId,
            role: MessageRole.Assistant,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            content: [
              {
                type: MessageContentBlockType.Text,
                text: SOFTWARE_FACTORY_CREATION_INTRO,
              },
            ],
          },
          {
            sessionId,
            sessionPath,
            id: introId,
            meta: { compactionSummaryId: this.lastSummaryRef?.id },
          }
        );
        if (result.appended) {
          this.params.updateAction({
            type: 'ADD_USER_MESSAGE',
            id: introId,
            role: MessageRole.Assistant,
            content: [
              {
                type: MessageContentBlockType.Text,
                text: SOFTWARE_FACTORY_CREATION_INTRO,
              },
            ],
          });
        }
      }

      const conversationHistory = this.params.getConversationHistory();
      const messageIndex =
        conversationHistory.length + (contextMessageId ? 1 : 0);
      const snapshotService = getFileSnapshotService();
      snapshotService.setMessageContext(userMessageId, messageIndex);

      // SessionStart hooks run during session creation/loading, but their
      // context should not be consumed until a real user message is submitted.
      // Resume-only runs do not insert a user message, so leave the context
      // pending for the next user-driven turn.
      if (!skipUserMessageInsertion) {
        const sessionStartContext =
          sessionService.consumePendingSessionStartContext();
        if (sessionStartContext) {
          batchActions.push({
            type: 'ADD_MESSAGE',
            role: MessageRole.System,
            content: sessionStartContext,
            options: { visibility: MessageVisibility.LLMOnly },
          });
          logInfo('[Agent] Injected SessionStart hook context', {
            sessionId,
            length: sessionStartContext.length,
          });
        }
      }

      if (hookContext) {
        batchActions.push({
          type: 'ADD_MESSAGE',
          role: MessageRole.System,
          content: hookContext,
          options: { visibility: MessageVisibility.LLMOnly },
        });
        logInfo('[Agent] Injected UserPromptSubmit hook context', {
          sessionId,
          length: hookContext.length,
        });
      }

      let submittedMessagesPersistence = Promise.resolve();
      // Resume runs apply non-user actions but do not append a user message.
      if (skipUserMessageInsertion) {
        if (batchActions.length > 0) {
          this.params.updateAction(batchActions);
        }
      } else {
        if (contextMessageId) {
          batchActions.push({
            type: 'ADD_CONTEXT_MESSAGE',
            id: contextMessageId,
            content: contextMessageContent,
          });
        }

        batchActions.push({
          type: 'ADD_USER_MESSAGE',
          content: userMessageContent,
          id: userMessageId,
          role: (role as MessageRole) ?? MessageRole.User,
          ...(sender ? { sender } : {}),
          ...(author ? { author } : {}),
          ...(visibility && {
            visibility: visibility as MessageVisibility,
          }),
        });

        this.params.updateAction(batchActions);
        if (
          pendingCanonicalArtifactLayoutNotice &&
          missionFileServiceForNotice
        ) {
          try {
            await missionFileServiceForNotice.markCanonicalArtifactLayoutNoticeShown();
          } catch (error) {
            logWarn(
              '[Agent] Failed to mark canonical artifact layout notice shown',
              {
                cause: error,
              }
            );
          }
        }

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
          ...(visibility && {
            visibility: visibility as MessageVisibility,
          }),
        };

        const parentId = sessionService.getParentMessageId() ?? undefined;
        const contextMessageToPersist: FactoryDroidMessage | null =
          contextMessageId
            ? {
                id: contextMessageId,
                role: MessageRole.User,
                content: contextMessageContent,
                visibility: MessageVisibility.LLMOnly,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              }
            : null;

        const persistContextMessage = contextMessageToPersist
          ? sessionService.appendMessage(contextMessageToPersist, {
              compactionSummaryId: this.lastSummaryRef?.id,
            })
          : Promise.resolve();

        submittedMessagesPersistence = persistContextMessage
          .then(() => {
            if (preparedTurnDynamicDiscoveryReminder) {
              acknowledgeDynamicDiscoveryReminder(
                sessionId,
                preparedTurnDynamicDiscoveryReminder
              );
            }
          })
          .then(() =>
            sessionService.appendMessage(userMessageToEmit, {
              compactionSummaryId: this.lastSummaryRef?.id,
              requestId,
              isUserSubmission: userMessageRun?.userMessageSource !== undefined,
            })
          )
          .then(() => {
            if (
              shouldGenerateAutomaticTitleForSubmittedMessage({
                hasPriorVisibleUserMessage,
                role,
                visibility,
              }) &&
              !sessionService.isSessionTitleManuallySet(sessionId)
            ) {
              void sessionService
                .generateSessionTitle(message)
                .then((title) => {
                  if (title) {
                    agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
                      sessionId,
                      title,
                      updateType: SessionTitleUpdateType.FirstUserMessage,
                    });
                  }

                  if (sessionService.isCurrentSessionBtwFork) {
                    return null;
                  }

                  return generateAndUpdateSessionTitle({
                    sessionId,
                    stage: SessionTitleAutoStage.FirstMessage,
                    firstUserText: message,
                  });
                })
                .then((title) => {
                  if (title) {
                    agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
                      sessionId,
                      title,
                      updateType: SessionTitleUpdateType.LlmGenerated,
                    });
                  }
                })
                .catch((error) => {
                  logException(
                    error,
                    '[Agent] Failed to generate first-message session title'
                  );
                });
            }
          })
          .catch((error) => {
            logException(error, '[Agent] Failed to persist submitted messages');
          })
          .finally(() => {
            const payload = {
              message: { ...userMessageToEmit, parentId },
              sessionId,
              requestId,
            };
            agentEventBus.emit(AgentEvent.UserMessage, payload);
          });
      }

      // Keep fetching billing for every model, including BYOK, without
      // delaying first inference. Only eligible 402 recovery, mission turns
      // (which reuse the limits their access gate fetched), and sessions
      // waiting to return to Standard wait for the network.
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
      // A mission orchestrator hears which agents a person renamed since its
      // last turn. Read while the turn starts; persisted before its first
      // request.
      let pendingAgentRenameReminder =
        mode.kind === 'resume'
          ? undefined
          : readMissionAgentRenameReminder(
              sessionId,
              sessionService.getCurrentSessionTags()
            );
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
        // Compare against the mode the session last ran with, not a live read
        // taken before the refresh: a Script worker failure flips the live
        // read asynchronously, so the notice would depend on when it landed.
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
        migrationActivatedAt: getActiveMigrationRecord(sessionId)?.activatedAt,
        // A Script worker failure flips this mid-turn, and the tool surface
        // follows it per request.
        toolExecutionMode: getEffectiveToolExecutionMode(),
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
      const rebuildSystemMessage = async (
        inputs = readSystemPromptInputs()
      ): Promise<void> => {
        systemPromptInputs = inputs;
        systemMessage = await this.llmCore.createSystemMessage(sessionId);
      };

      const summarizeCore = createSummarizer();
      const summarize: SummarizeFn = async (args) => {
        let compactionModelIsCustom = !!modelConfig.isCustom;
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
              compactionModelIsCustom = !!findCustomModel(
                modelId,
                getSettingsService().getCustomModels()
              );
            },
          });
        } catch (error) {
          failedCompaction = { error, isCustom: compactionModelIsCustom };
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
        reason: 'context_limit' | 'threshold',
        compactionParams: {
          conversationHistory: FactoryDroidMessage[];
          unfilteredMessages: FactoryDroidMessage[];
          systemMessage: TextBlock[];
          allTools: Anthropic.Tool[];
          sessionId: string;
          contextLimitFallbackModelId?: string;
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
        let compactionSucceeded = false;
        try {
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
            requireProgress: reason === 'context_limit',
          });

          logInfo('[Compaction] Result', {
            numMessagesRemoved: result.removedCount,
            tokens: result.newSummaryTokens ?? 0,
          });

          if (result.removedCount > 0) {
            this.llmCore.resetPromptCacheSnapshot(compactionParams.sessionId);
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

          this.params.addMessage(
            MessageRole.System,
            getI18n().t('common:compaction.notice'),
            {
              messageType: MessageType.Text,
              visibility: MessageVisibility.UserOnly,
            }
          );

          if (
            result.newSummaryText &&
            typeof result.newSummaryAnchorIndex === 'number'
          ) {
            // The screen keeps the segment this compaction just summarized;
            // only history through the *previous* LLM compaction's anchor is
            // hidden, so the first compaction hides nothing. The transcript is
            // the authority a resume reads, so the live path consults the same
            // records (before this compaction is appended) instead of the
            // in-memory refs, which a provider switch earlier in the turn
            // overwrites with its serialization baseline.
            const previousLlmCompaction =
              await sessionService.loadLatestLlmCompactionSummary(
                compactionParams.sessionId
              );
            const uiRenderCutoffMessageId =
              deriveUiRenderCutoffMessageId(
                this.params.getRawConversationHistory(),
                { anchorMessageId: previousLlmCompaction?.anchorMessage?.id }
              ) ?? null;

            const { id: compactionSummaryId, systemInfoText } =
              sessionService.saveCompactionSummary({
                summaryText: result.newSummaryText,
                summaryTokens: result.newSummaryTokens ?? 0,
                summaryKind: CompactionSummaryKind.LlmSummary,
                anchorMessage: {
                  id: result.newSummaryAnchorId,
                  index: result.newSummaryAnchorIndex,
                },
                removedCount: result.removedCount,
                systemInfo: compactionSystemInfo,
                retainedLists: result.retainedLists,
              });

            // The compaction is committed, so the subagents it summarized
            // away are now owed an announcement to the next request. An
            // aborted or failed summarization never reaches here.
            markPendingCompactionRosterAnnouncement(
              compactionParams.sessionId,
              compactionSummaryId
            );

            // Applied even when null: an anchor that no longer resolves in
            // the live history fails open, and a boundary from an earlier
            // compaction must not outlive it.
            this.params.setUiRenderCutoff?.(uiRenderCutoffMessageId);
            logInfo('[Compaction] Applied UI render cutoff after compaction', {
              cutoffMessageId: uiRenderCutoffMessageId ?? undefined,
              count: compactionParams.conversationHistory.length,
            });

            agentEventBus.emit(AgentEvent.SessionCompacted, {
              sessionId: compactionParams.sessionId,
              visibleBoundaryMessageId: uiRenderCutoffMessageId,
              summaryId: compactionSummaryId,
              removedCount: result.removedCount,
            });

            const newSummaryMeta: LastSummaryMeta = {
              id: compactionSummaryId,
              text: result.newSummaryText,
              anchorId: result.newSummaryAnchorId,
              anchorIndex: result.newSummaryAnchorIndex,
              tokens: result.newSummaryTokens ?? 0,
              removedCount: result.removedCount,
              systemInfo: compactionSystemInfo,
              // The frozen bytes just persisted; without them the injected
              // summary's env block is re-rendered live for the rest of the
              // turn and can drift (date rollover, tag change) mid-turn.
              systemInfoText,
              summaryKind: CompactionSummaryKind.LlmSummary,
              // Gates the env-block collapse in setSummaryRefs. Omitting it
              // would not skip the collapse, only delay it a turn: the
              // mid-turn retry would ship already-dropped blocks.
              createdAt: new Date().toISOString(),
              ...result.retainedLists,
            };
            this.setSummaryRefs(newSummaryMeta, newSummaryMeta);
            DynamicContextDiscovery.getInstance().startPostCompactionDiscoveryEpoch(
              compactionParams.sessionId,
              compactionSummaryId
            );
            try {
              const compactedSkills = await getAdvertisableSkills({
                sessionId: compactionParams.sessionId,
                compactionId: compactionSummaryId,
              });
              const compactedSkillsReminder = formatAvailableSkillsReminder(
                compactedSkills,
                {
                  workingTokenLimit: skillsWorkingTokenLimit,
                  priority: skillReminderPriority,
                }
              );
              reattachSkillsReminderFreezeBySession.set(
                compactionParams.sessionId,
                {
                  summaryId: compactionSummaryId,
                  text: compactedSkillsReminder,
                  announcedSkillNames: compactedSkillsReminder
                    ? extractSkillReminderNames(compactedSkillsReminder)
                    : null,
                }
              );
            } catch (error) {
              reattachSkillsReminderFreezeBySession.delete(
                compactionParams.sessionId
              );
              logWarn(
                '[Compaction] Failed to consolidate skills after compaction',
                {
                  error:
                    error instanceof Error ? error.message : 'Unknown error',
                }
              );
            }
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
        } catch (error) {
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
          throw error;
        } finally {
          this.compactionAbortRef = null;
          telemetryClient.clearCompactionReason();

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

      const drainAndInjectQueuedUserMessages = async (): Promise<boolean> => {
        const drained = await this.params.drainAllQueuedUserMessages?.();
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
          onCoalescedUserMessagePersisted:
            this.params.onCoalescedUserMessagePersisted,
          admitUserMessage: async (queuedMessage, queuedRequestId) => {
            if (
              !(await this.refuseOversizedUserMessage(
                queuedMessage,
                queuedRequestId
              ))
            ) {
              return true;
            }
            this.params.onQueuedUserMessageRejected?.(queuedMessage.id);
            return false;
          },
        });
        userMessageSource = injection.userMessageSource;
        return injection.injected;
      };
      injectQueuedUserMessagesAtTurnEnd = drainAndInjectQueuedUserMessages;

      // Returns true when the failed turn should be re-sent on the next Auto
      // Model router candidate, which is already promoted.
      const promoteAutoModelFallback = (error: unknown): boolean => {
        // Stop Auto on a managed gate rejection; custom endpoints may rotate.
        if (!modelConfig.isCustom && isProxyGateForbiddenError(error)) {
          return false;
        }
        const reason = getAutoModelFallbackReason(error);
        if (!reason) return false;
        const promoted = sessionService.promoteFactoryRouterFallback(reason);
        if (!promoted) return false;
        // A pending refusal-retry override outranks the router pick at the
        // loop head, so leaving it set would re-send on the same model.
        refusalRetryModelOverride = null;
        refusalRetryFromModel = null;
        refusalRetryCreditToken = undefined;
        this.params.discardInFlightAssistantMessage?.();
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

      // Request-boundary reminders must follow the submitted context/user
      // messages in the persisted transcript as well as in memory.
      await submittedMessagesPersistence;
      if (!resumeFromPendingTools) {
        await drainAndInjectQueuedUserMessages();
      }

      let preSendCompactionAttempted = false;
      // A refusal of an in-place retry below is carried to the next
      // iteration, which rethrows it before sending anything: a content
      // refusal into the refusal ladder, a context refusal into context-limit
      // recovery. The context case runs once until a send succeeds: recovery
      // re-persists reminders, so compaction always has a message to
      // summarize and would never end the cycle itself.
      const retryRefusal: { pending?: unknown; carried: boolean } = {
        carried: false,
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
          return;
        }
        pendingCatalogSettlements = catalogSettlements;
        progressOutcome = AgentPhaseOutcome.Success;
      };

      // Agent loop
      while (true) {
        const iterationSpan = startAgentIteration(sessionId);
        try {
          // Resume interrupted tool execution: skip LLM call, re-execute
          // the pending tools, persist results, and continue the loop.
          if (resumeFromPendingTools) {
            resumeFromPendingTools = false;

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

            if (toolExecCancelled) {
              await this.finalizePluginSetupReminder(
                pluginSetupReminder || pendingPluginSetupReminder,
                false
              );
              pendingPluginSetupReminder = '';
              progressOutcome = AgentPhaseOutcome.Cancelled;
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

          const previousModelSetting = modelSetting;
          isSpecMode = getSessionService().isSpecMode();
          // Re-resolve the full model context (not just the id): a mid-turn
          // model change (router re-prime, fallback promotion) must also
          // refresh modelConfig/provider so later failures are not
          // classified against the model that was just replaced.
          ({ modelSetting, modelConfig, provider, reasoningEffort } =
            resolveTurnModelContext(sessionService));
          // The retry runs before we know it works, so it overrides the model
          // for this turn only; the session is pinned in
          // `commitRefusalRetryModel` once the turn actually succeeds. A retry
          // that also refuses therefore leaves the user's selection untouched.
          if (refusalRetryModelOverride) {
            modelSetting = refusalRetryModelOverride;
            modelConfig = getTuiModelConfig(modelSetting);
            provider = modelConfig.modelProvider;
          }
          telemetryClient.setModelId(modelSetting);

          if (
            previousModelSetting &&
            modelSetting &&
            previousModelSetting !== modelSetting
          ) {
            const previousProvider =
              getTuiModelConfig(previousModelSetting).modelProvider;
            const newProvider = getTuiModelConfig(modelSetting).modelProvider;

            if (previousProvider !== newProvider) {
              logInfo(
                '[Agent] Provider changed during agent loop, serializing conversation',
                {
                  previousModelId: previousModelSetting,
                  modelId: modelSetting,
                  fromApiProvider: previousProvider,
                  toApiProvider: newProvider,
                }
              );

              const currentHistory = this.params.getConversationHistory();
              const { serializablePrefix } =
                splitProviderSwitchHistoryForActiveTurn(currentHistory);

              if (
                serializablePrefix.length > 0 &&
                !isAnchoredAtLastMessage(
                  this.lastSummaryRef,
                  serializablePrefix
                )
              ) {
                const newSummary = await serializeAndPersistForProviderSwitch(
                  sessionService,
                  {
                    sessionId,
                    messages: serializablePrefix,
                    unfilteredMessages: this.params.getRawConversationHistory(),
                    destinationModelId: modelSetting,
                    toolExecutionMode: getEffectiveToolExecutionMode(),
                  }
                );

                if (newSummary) {
                  // Treat provider-switch serialization as a valid baseline
                  // for subsequent compaction so it won't select a suffix
                  // that straddles the provider-switch boundary.
                  this.setSummaryRefs(newSummary, newSummary);
                  logInfo(
                    '[Agent] Serialized conversation for provider switch',
                    {
                      tokens: newSummary.tokens,
                      adjustedIndex: newSummary.anchorIndex,
                    }
                  );
                }
              }

              sessionService.updateLockedModelProvider(newProvider);
            }
          }

          await this.persistDeferredScriptToolReminder(sessionId);
          await sessionService.reconcileMissionCloudSync();
          await this.persistSharedFolderNotice(sessionId);
          // Read live mode at each request boundary, after any compaction.
          // Persist rather than re-attaching turn-start state into the request.
          await persistCurrentSpecModeReminder();
          if (pendingToolExecutionModeReminder) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              pendingToolExecutionModeReminder,
              { compactionSummaryId: this.lastSummaryRef?.id }
            );
            if (persisted) pendingToolExecutionModeReminder = undefined;
          }
          if (pendingAgentRenameReminder) {
            const renameReminder = await pendingAgentRenameReminder;
            pendingAgentRenameReminder = undefined;
            if (
              renameReminder &&
              (await persistLlmOnlyReminder(
                this.params.updateAction,
                renameReminder.text,
                { compactionSummaryId: this.lastSummaryRef?.id }
              ))
            ) {
              renameReminder.commit();
            }
          }
          if (
            !refusalRetryModelOverride &&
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
          const savedDraftReminder = formatSoftwareFactorySavedDraftReminder(
            sessionService.getCurrentSessionTags(),
            sessionId
          );
          if (
            savedDraftReminder &&
            !historyContainsReminderAfterSummary(
              rawHistory,
              savedDraftReminder,
              this.lastSummaryRef
            )
          ) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              savedDraftReminder,
              { compactionSummaryId: this.lastSummaryRef?.id }
            );
            if (persisted) rawHistory = this.params.getConversationHistory();
          }
          if (await persistBtwForkReminder()) {
            rawHistory = this.params.getConversationHistory();
          }
          const currentCreationInterview =
            resolveSoftwareFactoryCreationInterviewScope(
              sessionService.getCurrentSessionTags(),
              sessionId
            );
          const creationInterviewReminder =
            formatSoftwareFactoryCreationInterviewReminder(
              sessionService.getCurrentSessionTags(),
              sessionId
            );
          if (
            creationInterviewReminder &&
            currentCreationInterview &&
            sessionService.hasPersistedMessage(
              `sf-creation-intro-${currentCreationInterview.requestId}`
            ) &&
            !historyContainsReminderAfterSummary(
              rawHistory,
              creationInterviewReminder,
              this.lastSummaryRef
            )
          ) {
            const persisted = await persistLlmOnlyReminder(
              this.params.updateAction,
              creationInterviewReminder,
              { compactionSummaryId: this.lastSummaryRef?.id }
            );
            if (persisted) rawHistory = this.params.getConversationHistory();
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
              { compactionSummaryId: this.lastSummaryRef?.id }
            );
            if (persisted) {
              rawHistory = this.params.getConversationHistory();
            }
          }
          if (await this.persistCompactionRosterReminders(sessionId)) {
            rawHistory = this.params.getConversationHistory();
          }
          // Compaction summarizes the transcript as it stood at turn start,
          // before any summary is attached. Snapshot now, transform only
          // if context-limit recovery needs it.
          const compactionHistory = [...rawHistory];
          const historyWithSummary = assembleRequestHistory({
            rawHistory,
            lastSummary: this.lastSummaryRef,
            reminders: [
              // Re-attach the stable-text reminders compaction can drop.
              // Live-state reminders (catalog deltas, MCP auth) are instead
              // re-announced append-only by turn start and the auth watcher.
              // Worded for this request's mode, like the retained copies: a
              // model switch or a Script worker failure can change the mode
              // after the turn-start build.
              rewriteReminderForToolExecutionMode(
                currentDeferredToolsReminder,
                getEffectiveToolExecutionMode()
              ),
              skillsReminderForReattach,
              subagentsReminderForReattach,
            ],
          });
          const currentModel = modelSetting;
          let cachedHistory: FactoryDroidMessageWithCaching[] =
            this.llmCore.prepareMessagesWithCaching(historyWithSummary, {
              sessionId,
              modelId: currentModel,
            });
          const providerRouting = {
            apiProviderLock:
              sessionService.getCurrentSessionId() === sessionId
                ? (sessionService.getLockedApiProvider() ?? undefined)
                : undefined,
          };
          // Request-only messages disappear on later sends. Keep them beyond
          // every cache boundary and retain the same suffix on in-place retries.
          const requestHistory = await maybeInjectUpgradeNudge(
            structuredOutputMessages.length > 0
              ? [...cachedHistory, ...structuredOutputMessages]
              : cachedHistory
          );
          const requestOnlyMessages = requestHistory.slice(
            cachedHistory.length
          );
          const requestOnlyMessageIds = new Set(
            requestOnlyMessages.map((entry) => entry.id)
          );
          let signatureRecoveryRequestHistory:
            | readonly FactoryDroidMessage[]
            | undefined;

          // Snapshot loop-mutable variables so the closure below is safe.
          const currentCreditToken = refusalRetryCreditToken;
          const currentSpecMode = isSpecMode;
          // Router attribution for the persisted assistant message: set when
          // the active slot is router-configured, so `currentModel` is a
          // routed pick rather than a direct user choice.
          const activeModelForAttribution =
            sessionService.getDisplayActiveModel();
          const currentRouterId = isRouterModel(activeModelForAttribution)
            ? activeModelForAttribution
            : undefined;
          let currentReasoningEffort = reasoningEffort;
          const currentOutputFormat =
            finalStructuredOutputObligation?.outputFormat;
          // Same resolver and inputs the send below uses, so the snapshot's
          // tools (deferred catalog included) match the request byte-for-byte.
          const resolvedTools = await this.llmCore.getAllTools(
            sessionId,
            currentOutputFormat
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
          cancelPromptCachePromotion(sessionId);
          let chatPrefixSnapshot: ChatPrefixSnapshot = {
            sessionId,
            modelId: currentModel,
            isSpecMode: currentSpecMode,
            reasoningEffort: currentReasoningEffort,
            sessionOrigin: sessionService.getCurrentSessionOrigin(),
            sessionTags: sessionService.getCurrentSessionTags(),
            decompSessionType: sessionService.getDecompSessionType(),
            systemMessage: currentSystemMessage,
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
            capturedAt: Date.now(),
          };
          setChatPrefixSnapshot(chatPrefixSnapshot);
          const updateChatPrefixSnapshot = (apiProviderLock?: ApiProvider) => {
            chatPrefixSnapshot = {
              ...chatPrefixSnapshot,
              preparedHistory: cachedHistory,
              reasoningEffort: currentReasoningEffort,
              providerRouting: apiProviderLock
                ? { apiProviderLock }
                : chatPrefixSnapshot.providerRouting,
            };
            setChatPrefixSnapshot(chatPrefixSnapshot);
          };

          // Helper to create a doSend with the shared params for this iteration,
          // varying only the conversation history, S3 logging flag and which
          // attempt of the iteration the call is.
          const makeDoSend = ({
            history,
            allowContextLimitS3Logging,
            attempt = 1,
          }: {
            history: FactoryDroidMessageWithCaching[];
            allowContextLimitS3Logging: boolean;
            attempt?: number;
          }) => {
            if (attempt > 1) updateChatPrefixSnapshot();
            const sendHistory =
              requestOnlyMessages.length > 0
                ? [...history, ...requestOnlyMessages]
                : history;
            return createDoSendFunction({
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
              updateThinkingBlock: this.params.updateThinkingBlock,
              appendThinkingDelta: this.params.appendThinkingDelta,
              markThinkingComplete: this.params.markThinkingComplete,
              markTextComplete: this.params.markTextComplete,
              finalizeAssistantMessage: this.params.finalizeAssistantMessage,
              finalizeContentBlocks: this.params.finalizeContentBlocks,
              addToolCall: this.params.addToolCall,
              addReasoningBlock: this.params.addReasoningBlock,
              addChatCompletionReasoning:
                this.params.addChatCompletionReasoning,
              allowContextLimitS3Logging,
              clearUnfinishedToolCallInvocations:
                this.params.clearUnfinishedToolCallInvocations,
              discardInFlightAssistantMessage:
                this.params.discardInFlightAssistantMessage,
              onRequestHistoryPrepared: (messages) => {
                signatureRecoveryRequestHistory = messages.filter(
                  (entry) => !requestOnlyMessageIds.has(entry.id)
                );
              },
              onPromptCacheSessionIdResolved: (promptCacheSessionId) => {
                chatPrefixSnapshot = {
                  ...chatPrefixSnapshot,
                  promptCacheSessionId,
                };
                setChatPrefixSnapshot(chatPrefixSnapshot);
              },
              onReasoningEffortChange: (_from, to) => {
                currentReasoningEffort = to;
                // The provider is sending a different effort than captured;
                // re-capture so the reuse path pins what actually warmed.
                updateChatPrefixSnapshot();
                if (currentSpecMode && sessionService.hasSpecModeModel()) {
                  sessionService.setSpecModeReasoningEffort(to);
                } else {
                  sessionService.setReasoningEffort(to);
                }
              },
              modelId: currentModel,
              isSpecMode: currentSpecMode,
              reasoningEffort: currentReasoningEffort,
              outputFormat: currentOutputFormat,
              llmAttempt: attempt,
              maxTokensOverride: capOutputTokensToModelWindow({
                modelId: currentModel,
                reasoningEffort: currentReasoningEffort,
              }),
            });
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
              if (promoteAutoModelFallback(retryErr)) {
                return undefined;
              }
              if (
                !(
                  isContextLimitError(retryErr) ||
                  isRequestTooLargeError(retryErr)
                ) ||
                retryRefusal.carried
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
            allowContextLimitS3Logging: false,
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
              this.params.discardInFlightAssistantMessage?.();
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
                refusalRetryModelOverride = retryModel;
                // Redeeming reprices the already-cached span at cache-read
                // rates; prompt caches are per-model, so without it the retry
                // pays cold cache-writes on the new model. A prefill claim is
                // not redeemed yet: it requires echoing the refused content
                // back, so the credit is skipped rather than sent with a body
                // the server would reject.
                refusalRetryCreditToken =
                  err instanceof LLMContentModerationError &&
                  !err.hasPrefillClaim
                    ? err.creditToken
                    : undefined;
                this.params.discardInFlightAssistantMessage?.();
                recordRefusalOutcome('retried', modelSetting, err);
                logInfo('[Agent] Retrying refused turn on another model', {
                  modelId: modelSetting,
                  fallbackModelId: retryModel,
                  refusalCategory:
                    err instanceof LLMContentModerationError
                      ? err.refusalCategory
                      : undefined,
                });
                refusalRetryFromModel = modelSetting;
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
              refusalRetryCreditToken !== undefined &&
              isFallbackCreditRejection(err)
            ) {
              logInfo('[Agent] Fallback credit rejected; retrying unpriced', {
                modelId: modelSetting,
              });
              refusalRetryCreditToken = undefined;
              continue;
            }

            const factory402Body = getFactoryDisplayable402Body(err);
            if (factory402Body !== null) {
              // Enterprise per-user caps (reason `UserOverQuota`) apply
              // across every model, so a Droid Core swap cannot unblock
              // the user and would silently override the org admin's model
              // policy. Never attempt a swap for those; surface the notice.
              const isEnterpriseCap =
                factory402Body.reason === FACTORY_402_REASON_USER_OVER_QUOTA;
              // Factory-displayable 402: try a transparent Droid Core
              // auto-swap. Eligibility (overage preference, recommended
              // core model, eligible slot) is enforced inside the util.
              let swapResult = { didSwap: false };
              if (!isEnterpriseCap) {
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
              refusalRetryModelOverride = null;
              refusalRetryFromModel = null;
              refusalRetryCreditToken = undefined;
              this.params.discardInFlightAssistantMessage?.();
              if (
                await this.persistLoopNudge(
                  wrapInSystemReminder(REFUSAL_CONTINUE_REMINDER)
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
                break;
              }
              throw err;
            }

            if (isThinkingSignatureError(err)) {
              // Recover from signature errors by stripping problematic
              // thinking blocks and retrying once.
              logWarn(
                '[Agent] Thinking signature error, stripping blocks and retrying',
                {
                  error: err instanceof Error ? err.message : 'Unknown',
                }
              );
              // Signature locations refer to the canonical prefix as sent.
              // Exclude the temporary suffix from end-relative recovery
              // indexing.
              const recovery = this.llmCore.prepareMessagesWithCaching(
                historyWithSummary,
                {
                  sessionId,
                  modelId: currentModel,
                  signatureRecovery: {
                    error: err,
                    requestHistory: signatureRecoveryRequestHistory,
                  },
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
                        recovery.sourceMessages
                      ),
                      lastStrippedMessageIndex:
                        recovery.lastStrippedMessageIndex,
                      lastSummary: this.lastSummaryRef,
                    })
                  : undefined;
              if (newSummary) {
                this.setSummaryRefs(newSummary, newSummary);
              }

              const { doSend: retryDoSend, assistantMessageId: retryMsgId } =
                makeDoSend({
                  history: cachedHistory,
                  allowContextLimitS3Logging: true,
                  attempt: 2,
                });
              assistantMessageIdForPersistence = retryMsgId;
              const retryResult = await sendRetry(retryDoSend);
              if (!retryResult) continue;
              streamingResult = retryResult;

              logInfo('[Agent] Recovered from thinking signature error', {
                count: recovery.strippedCount,
              });
            } else if (
              !isContextLimitError(err) &&
              !isRequestTooLargeError(err)
            ) {
              throw err;
            } else {
              // A size refusal takes the same recovery as a token overflow:
              // each compaction can summarize away large retained content,
              // and `retryRefusal.carried` caps the in-place refusal chain at
              // two compactions.
              const contextLimitFallbackModelId =
                getContextLimitCompactionFallbackModel(currentModel);
              if (contextLimitFallbackModelId) {
                logInfo(
                  '[Compaction] Context-limit compaction will retry with Droid Core fallback model if needed',
                  { modelId: contextLimitFallbackModelId }
                );
              }

              updateChatPrefixSnapshot();
              const { newSummaryText } = await runCompaction('context_limit', {
                conversationHistory: applyOutputTransforms(compactionHistory),
                unfilteredMessages: this.params.getRawConversationHistory(),
                systemMessage,
                allTools,
                sessionId,
                ...(contextLimitFallbackModelId
                  ? { contextLimitFallbackModelId }
                  : {}),
              });
              // Without a new summary the retry would resend the same
              // over-window request.
              if (!newSummaryText) {
                throw isRequestTooLargeError(err)
                  ? new LLMRequestTooLargeError({ cause: err })
                  : new LLMContextLengthExceededError({ cause: err });
              }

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
              // (re-classification landed on a different model, or a Script
              // worker failure flipped the tool surface), hand the retry to
              // the next iteration: the loop head is the only owner of the
              // system-prompt refresh, model re-resolution and
              // provider-switch serialization, and the compacted transcript
              // is already on `lastSummaryRef`. A failed re-prime leaves no
              // routed pick and keeps the in-place retry on the current one.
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
                refusalRetryModelOverride ??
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
              await persistCurrentSpecModeReminder();
              // The retry is the first request that uses the compaction this
              // recovery just committed, and it assembles in place rather
              // than re-entering the per-request reminder block above.
              await this.persistCompactionRosterReminders(sessionId);
              await persistBtwForkReminder();
              cachedHistory = this.llmCore.prepareMessagesWithCaching(
                assembleRequestHistory({
                  rawHistory: this.params.getConversationHistory(),
                  lastSummary: this.lastSummaryRef,
                  reminders: [
                    rewriteReminderForToolExecutionMode(
                      currentDeferredToolsReminder,
                      getEffectiveToolExecutionMode()
                    ),
                    skillsReminderForReattach,
                    subagentsReminderForReattach,
                  ],
                }),
                { sessionId, modelId: currentModel }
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
                  allowContextLimitS3Logging: true,
                  attempt: 2,
                });
              assistantMessageIdForPersistence = retryMsgId;
              const retryResult = await sendRetry(retryDoSend);
              if (!retryResult) continue;
              streamingResult = retryResult;
            }
          }
          retryRefusal.carried = false;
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
            break;
          }

          // Every accepted response passes here, whether the main send or a
          // recovery retry produced it, and a cancelled one has already left.
          if (refusalRetryModelOverride && refusalRetryFromModel) {
            servedByRefusalRetry = true;
            this.commitRefusalRetryModel({
              fromModel: refusalRetryFromModel,
              toModel: refusalRetryModelOverride,
            });
            refusalRetryModelOverride = null;
            refusalRetryFromModel = null;
            refusalRetryCreditToken = undefined;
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

          // `modelId` records the model that served the turn, so a server-side
          // refusal fallback must be attributed to the model that took over
          // rather than the one the session requested.
          const servedByFallbackModel = getServedFallbackModelId(
            streamingResult.contentBlocks
          );

          if (assistantContent.length > 0) {
            if (streamingResult.thinkingContent) {
              logInfo(
                '[Agent] Persisting assistant message with thinking block'
              );
            }

            const assistantMessage: FactoryDroidMessage = {
              id: assistantMessageIdForPersistence,
              role: MessageRole.Assistant,
              content: assistantContent,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              modelId: servedByFallbackModel ?? currentModel,
              ...(streamingResult.usedApiProvider && {
                apiProvider: streamingResult.usedApiProvider,
              }),
              ...(currentRouterId ? { routerId: currentRouterId } : {}),
              reasoningEffort: currentReasoningEffort,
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
            await sessionService.appendMessage(assistantMessage, {
              compactionSummaryId: this.lastSummaryRef?.id,
            });

            // Routed messages alone carry a reason; the persisted message is
            // the other half of the record, so this follows the append.
            if (currentRouterId) {
              CustomerMetrics.recordRouterReason({
                servedModelId: servedByFallbackModel ?? currentModel,
                pickReason:
                  sessionService.getEffectiveFactoryRouterModel()?.reason,
                servedByFallbackModel:
                  servedByFallbackModel !== undefined || servedByRefusalRetry,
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
                  loadedBefore: new Set(
                    getDeferredToolsService().getLoaded(sessionId)
                  ),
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
                loaded: getDeferredToolsService().getLoaded(sessionId),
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
            const {
              wasCancelled: toolExecCancelled,
              shouldStopAfterTools,
              specHandoffPayload,
              toolResultSignature: executedToolResultSignature,
              pluginSetupReminder,
            } = await this.executeToolsAndPersist(
              toolUsesForPersistence,
              assistantMessageIdForPersistence,
              sessionId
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
              if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
                this._endedEarlyForInsufficientPermission = true;
                const autonomyMode =
                  getSessionService().getCurrentAutonomyMode();
                const t = getI18n().t;
                let guidance = t('common:execMode.guidanceDefault');
                if (autonomyMode === AutonomyMode.AutoLow) {
                  guidance = t('common:execMode.guidanceLow');
                } else if (autonomyMode === AutonomyMode.AutoMedium) {
                  guidance = t('common:execMode.guidanceMedium');
                } else if (autonomyMode === AutonomyMode.AutoHigh) {
                  guidance = t('common:execMode.guidanceHigh');
                } else if (autonomyMode === AutonomyMode.Spec) {
                  guidance = t('common:execMode.guidanceSpec');
                }
                const finalMsg = t('common:execMode.insufficientPermission', {
                  guidance,
                });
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

                void sessionService
                  .appendMessage(finalMessage, {
                    compactionSummaryId: this.lastSummaryRef?.id,
                  })
                  .catch((error) => {
                    logException(
                      error,
                      '[Agent] Failed to persist final assistant message after early exit'
                    );
                  });
              }
              progressOutcome = AgentPhaseOutcome.Cancelled;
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
          if (
            !toolWasCancelled &&
            getSessionService().getCompactionThresholdCheckEnabled()
          ) {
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
              limit: compactionTokenLimit,
              maxInputTokens: modelMaxInputTokens,
              state:
                totalTokensForUsage > compactionTokenLimit ? 'over' : 'under',
            });
            if (totalTokensForUsage <= compactionTokenLimit) {
              if (
                this.thresholdCompactionSuppressionRef?.sessionId ===
                  sessionId &&
                this.thresholdCompactionSuppressionRef.modelId ===
                  modelSetting &&
                this.thresholdCompactionSuppressionRef.limit ===
                  compactionTokenLimit
              ) {
                this.thresholdCompactionSuppressionRef = null;
              }
            } else if (
              this.thresholdCompactionSuppressionRef?.sessionId === sessionId &&
              this.thresholdCompactionSuppressionRef.modelId === modelSetting &&
              this.thresholdCompactionSuppressionRef.limit ===
                compactionTokenLimit
            ) {
              logInfo(
                '[Compaction] Skipping threshold compaction after previous threshold compaction did not lower usage below limit',
                {
                  tokens: totalTokensForUsage,
                  limit: compactionTokenLimit,
                }
              );
            } else {
              logInfo('[Compaction] Triggered', {
                tokens: totalTokensForUsage,
              });
              const freshTransformedHistory = applyOutputTransforms(
                this.params.getConversationHistory(),
                {
                  preserveTrailingAssistantMessages:
                    modelConfig.compactThroughLatestSignedThinking === true,
                }
              );

              // Threshold compaction is proactive — it fires at Droid's soft
              // limit, before the provider's hard context limit. A failure
              // here must not crash the turn: doing so emits an agent error
              // that, for an autonomous or Mission Control worker, triggers a
              // retry that resumes the still-over-threshold session, re-enters
              // the same failing compaction, and crashes again — an unbounded
              // loop that resends the full context each cycle and burns
              // credits (CL-291). On failure we keep the turn alive and fall
              // through to the suppression bookkeeping below so the next
              // over-threshold turn skips compaction instead of looping.
              try {
                await runCompaction('threshold', {
                  conversationHistory: freshTransformedHistory,
                  unfilteredMessages: this.params.getRawConversationHistory(),
                  systemMessage,
                  allTools,
                  sessionId,
                });
              } catch (compactionError) {
                if (isAbortError(compactionError)) {
                  throw compactionError;
                }
                logException(
                  compactionError,
                  '[Compaction] Threshold compaction failed; continuing without compaction',
                  { modelId: modelSetting }
                );
                getSessionController().setWorkingState(
                  DroidWorkingState.StreamingAssistantMessage
                );
              }
              this.thresholdCompactionSuppressionRef = {
                sessionId,
                modelId: modelSetting,
                limit: compactionTokenLimit,
              };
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
          const offeredBeforeBoundary = offeredToolNames;
          const settledCatalog = await this.deliverSettledToolCatalog({
            sessionId,
            turnId: catalogTurnId,
            offered: offeredBeforeBoundary,
            observed: observedToolNames,
          });
          offeredToolNames = settledCatalog.offered;
          observedToolNames = settledCatalog.observed;
          if (settledCatalog.reminder !== null) {
            // Compaction reattaches this text once no persisted copy is left,
            // so it must describe the rebuilt catalog, not the turn-start one.
            currentDeferredToolsReminder = settledCatalog.reminder;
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
            break;
          }

          // Work only becomes demonstrably multi-step partway through a turn,
          // and the turn-start check cannot see that: it ran before any of
          // these tool calls existed. Re-check at the same safe boundary so a
          // long tool burst is nudged while it is still running instead of
          // after the user sends their next message.
          if (hasToolUse && !todoSuggestionSent) {
            todoSuggestionSent = await this.maybeAppendTodoSuggestion();
          }
          if (hasToolUse && !todoStaleReminderSent) {
            todoStaleReminderSent = await this.maybeAppendStaleTodoReminder();
          }

          if (!hasToolUse) {
            await this.finalizePluginSetupReminder(
              pendingPluginSetupReminder,
              false
            );
            pendingPluginSetupReminder = '';
            const rawTrimmedLen = streamingResult.content.trim().length;
            const visibleLen = getVisibleAssistantText(
              streamingResult.content
            ).length;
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
                  wrapInSystemReminder(TOOL_CATALOG_SETTLED_REMINDER)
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
                  break;
                }
              }
              const incompleteNudge =
                streamingResult.stopReason ===
                  LanguageModelFinishReason.Length && rawTrimmedLen === 0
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
                await this.persistLoopNudge(incompleteNudge, {
                  skipIfLast: true,
                })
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
                break;
              }

              // Anti-runaway: after a Todo reminder nudge, treat *truly empty*
              // content as "model has nothing left to say" and exit cleanly.
              // Thinking-tag-only content (rawTrimmedLen > 0) must still
              // continue, otherwise CL-452 silent-completion regresses on the
              // post-reminder turn.
              if (todoCompletionReminderSent && rawTrimmedLen === 0) {
                progressOutcome = AgentPhaseOutcome.Success;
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
                break;
              }

              logInfo(
                '[Agent] Response had no visible output, continuing agent loop',
                {
                  length: rawTrimmedLen,
                }
              );
              if (
                await this.persistLoopNudge(wrapInSystemReminder('Continue.'))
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
                  wrapInSystemReminder(
                    TODO_COMPLETION_REMINDER[getEffectiveToolExecutionMode()]
                  )
                )
              ) {
                continue;
              }
              endTurnAfterRefusedNudge(catalogSettlements);
              break;
            }

            pendingCatalogSettlements = catalogSettlements;
            progressOutcome = AgentPhaseOutcome.Success;

            break;
          } else {
            // A tool call breaks the no-output run. Repeated calls are only a
            // no-progress loop when both their inputs and observable results
            // stay the same; polling calls with changing output must continue.
            consecutiveNoOutputTurns = 0;
            const toolCallSignature = computeToolCallSignature(
              toolUsesForPersistence
            );
            if (
              toolCallSignature !== null &&
              toolResultSignature !== null &&
              toolCallSignature === lastToolCallSignature &&
              toolResultSignature === lastToolResultSignature
            ) {
              consecutiveIdenticalToolTurns += 1;
            } else {
              consecutiveIdenticalToolTurns = 1;
            }
            lastToolCallSignature = toolCallSignature;
            lastToolResultSignature = toolResultSignature;

            const identicalToolCallPolicy = getIdenticalToolCallPolicy(
              toolUsesForPersistence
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
              this.persistSystem(
                'The model repeatedly issued the same tool call with identical arguments without making progress, so the agent stopped to avoid consuming the session in a loop. Send a new message to continue.',
                MessageVisibility.UserOnly
              );
              // A safety abort, not a completed turn: mark it as an error so the
              // no-progress stop is observable in telemetry and the terminal
              // progress marker reflects the failure.
              errorMessage = 'repeated_identical_tool_calls';
              terminalErrorType = 'repeated_identical_tool_calls';
              progressOutcome = AgentPhaseOutcome.Error;
              break;
            }

            if (
              consecutiveIdenticalToolTurns === identicalToolCallPolicy.nudgeAt
            ) {
              this.persistSystem(
                wrapInSystemReminder(
                  `You repeated identical tool calls ${consecutiveIdenticalToolTurns} times. Review the previous results and adjust the tool arguments or approach before continuing.`
                ),
                MessageVisibility.LLMOnly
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
          if (isAbortError(error)) {
            wasCancelled = true;
            progressOutcome = AgentPhaseOutcome.Cancelled;
            this.persistSystem(ABORT_NOTICE_TEXT, MessageVisibility.UserOnly);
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
      const isFactoryQuota402 =
        isPaymentRequired402 && getFactoryDisplayable402Body(error) !== null;
      const errorName = error instanceof Error ? error.name : undefined;

      if (error instanceof HookStopError || errorName === 'HookStopError') {
        shouldSkipEndOfLoopQueueDrain = true;
        this.params.addMessage(
          MessageRole.System,
          getI18n().t('common:appMessages.executionStoppedByHook', {
            message: errorMessage,
          }),
          { visibility: MessageVisibility.UserOnly }
        );
        ghosttyProgressMarkError();
        this.setAgentIdle();
        telemetryClient.setModelId(null);
        this.setState((prev) => ({
          ...prev,
          status: {
            ...prev.status,
            executionStartTime: undefined,
            state: AgentStatusState.Idle,
          },
        }));
        return true;
      }

      if (error instanceof AgentAbortError || errorName === 'AgentAbortError') {
        shouldSkipEndOfLoopQueueDrain = true;
        this.params.addMessage(
          MessageRole.System,
          getI18n().t('common:appMessages.agentAbortedByHook', {
            message: errorMessage,
          }),
          { visibility: MessageVisibility.UserOnly }
        );
        ghosttyProgressMarkError();
        this.setAgentIdle();
        telemetryClient.setModelId(null);
        this.setState((prev) => ({
          ...prev,
          status: {
            ...prev.status,
            executionStartTime: undefined,
            state: AgentStatusState.Idle,
          },
        }));
        return true;
      }

      const errorCompletionReason = classifyAgentTurnCompletionReason(error);
      const isManagedAuthError =
        !modelConfig.isCustom && isAuthenticationError(error);
      const errorModelIsCustom =
        failedCompaction && failedCompaction.error === error
          ? failedCompaction.isCustom
          : modelConfig.isCustom;
      const isManagedProxyGateForbidden =
        !errorModelIsCustom && isProxyGateForbiddenError(error);
      const gateLocale = isManagedProxyGateForbidden
        ? resolveLocale({
            saved: getSettingsService().getSettings().general?.locale,
            candidates: [getI18n().language],
          })
        : undefined;
      if (gateLocale) await loadLocale(gateLocale);
      // Computed once for `state.error` and the AgentError notification;
      // custom (BYOK) endpoints can return any body, so they keep the raw text.
      const userMessage = isManagedProxyGateForbidden
        ? getI18n().t('errors:agent.proxyGateForbidden', { lng: gateLocale })
        : isRequestTooLargeError(error)
          ? getI18n().t('errors:agent.requestTooLarge')
          : undefined;

      if (errorMessage.includes('Request was aborted')) {
        logWarn('[Agent] Request was aborted by user', {
          cause: error,
        });
      } else if (isManagedAuthError) {
        logWarn('[Agent] Request failed due to authentication error', {
          cause: error,
        });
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
      } else {
        logAgentException(error, '[Agent] runAgent error', {
          severity: 'severe',
          modelId: modelSetting,
        });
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

      const currentSessionId = getSessionService().getCurrentSessionId();
      if (currentSessionId) {
        agentEventBus.emit(AgentEvent.AgentError, {
          error,
          sessionId: currentSessionId,
          userMessage,
        });
      }

      // A leased-credential failure keeps the timeout or dropped connection
      // that caused it as its `cause`; it needs the BYOK credential guidance,
      // not the generic network or timeout copy.
      const isLeasedCredentialError = isLeasedCredentialFailure(error);
      const networkCause = isLeasedCredentialError
        ? undefined
        : classifyNetworkFailureCause(error);
      if (isOverloadedError(error)) {
        this.persistSystem(
          getI18n().t('errors:agent.overloaded'),
          MessageVisibility.UserOnly
        );
      } else if (isContentModerationError(error)) {
        this.params.discardInFlightAssistantMessage?.();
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
        let endpointUrl: string | undefined;
        if (modelConfig.isCustom) {
          const byokModel = findCustomModel(
            modelSetting,
            getSettingsService().getCustomModels()
          );
          endpointUrl = byokModel?.baseUrl ?? undefined;
        } else {
          endpointUrl = getProxyBaseURL(
            modelSetting,
            modelConfig.modelProvider,
            getManagedLlmProxyUrls()
          );
        }

        let host = getI18n().t('errors:agent.networkEndpointFallback');
        try {
          if (endpointUrl) {
            host = new URL(endpointUrl).origin;
          }
        } catch {
          // Keep the localized fallback when the configured endpoint is
          // missing or malformed.
        }

        const networkMessage = getI18n().t(getNetworkErrorKey(networkCause), {
          host,
        });
        this.persistSystem(networkMessage, MessageVisibility.UserOnly);
      } else if (
        ModelInit.isApiKeyHelperTimeout(
          error,
          findCustomModel(modelSetting, getSettingsService().getCustomModels())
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
        const factoryBody = getFactoryDisplayable402Body(error);
        if (factoryBody) {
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
      telemetryClient.setModelId(null);
    } finally {
      sessionService.endProviderRoutingTurn(
        providerRoutingTurnId,
        turnSessionId ?? null
      );
      await wrapUpTurn();
    }

    if (missionWrapUpFailure) {
      throw missionWrapUpFailure.error;
    }

    if (endOfTurnContinuationError) {
      throw endOfTurnContinuationError;
    }

    if (queuedEndOfLoopMessage) {
      this.stopHookActiveRef = false;
      this.runningRef = false;
      return this.runAgentWithUserMessage(queuedEndOfLoopMessage);
    }

    if (endOfTurnContinuationText) {
      this.stopHookActiveRef = false;
      this.runningRef = false;
      return this.runAgentWithUserMessage({
        message: endOfTurnContinuationText,
        providerRoutingTurnId,
        role: MessageRole.User,
        visibility: MessageVisibility.LLMOnly,
        structuredOutputObligation: this.structuredOutputObligation,
        catalogContinuationSpent: catalogFollowUpSpent,
      });
    }

    // Handle Stop hook continuation
    if (shouldContinueFromStopHook && stopHookReasonToInject) {
      logInfo('[Agent] Continuing with Stop hook reason', {
        reason: stopHookReasonToInject,
      });

      this.stopHookActiveRef = true;

      this.runningRef = false;

      return this.runAgentWithUserMessage({
        message: stopHookReasonToInject,
        providerRoutingTurnId,
        structuredOutputObligation: this.structuredOutputObligation,
        catalogContinuationSpent: catalogFollowUpSpent,
      });
    }

    this.stopHookActiveRef = false;

    return true;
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
   * the in-memory copy kept suppressing its re-announcement. A failed append
   * rejects with nothing published, so the caller's next chance re-derives
   * the message from state that still shows it undelivered.
   */
  private async appendLlmOnlyContextMessage(
    id: string,
    text: string
  ): Promise<void> {
    const content: ContentBlock[] = [
      { type: MessageContentBlockType.Text, text },
    ];
    await getSessionService().appendMessage(
      {
        id,
        role: MessageRole.User,
        content,
        visibility: MessageVisibility.LLMOnly,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { compactionSummaryId: this.lastSummaryRef?.id }
    );
    this.params.updateAction({ type: 'ADD_CONTEXT_MESSAGE', id, content });
  }

  /**
   * Mid-turn counterpart to the turn-start todo suggestion. Returns whether
   * the reminder was appended so the caller can latch it for the rest of the
   * turn.
   */
  private async maybeAppendTodoSuggestion(): Promise<boolean> {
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
      await this.appendLlmOnlyContextMessage(
        `todo-suggest-${generateUUID()}`,
        wrapInSystemReminder(
          TODO_WRITE_NOT_CALLED_REMINDER[getEffectiveToolExecutionMode()]
        )
      );
      return true;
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
  private async maybeAppendStaleTodoReminder(): Promise<boolean> {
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

      await this.appendLlmOnlyContextMessage(
        `todo-stale-${generateUUID()}`,
        buildStaleTodoReminder(toolCallsSinceLastTodo)
      );
      return true;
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
    prepared: Awaited<ReturnType<typeof prepareDeferredToolsForTurn>>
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
    // repetition of the ledger's newest block.
    const lastCatalogBlock = lastReminderTextMatching(
      retainedHistory,
      (text) =>
        isUnifiedToolsReminder(text) || isUnifiedToolsDeltaReminder(text)
    );
    return announcement.text === lastCatalogBlock ? null : announcement.text;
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
    reminder: string | null;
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
      reminder: null,
      earnedBy: [],
      pending,
    };
    if (!changed) return unchanged;
    let offered: LateToolCatalogToolNames;
    let reminder: string;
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
    try {
      const history = this.params.getConversationHistory();
      const prepared = await prepareDeferredToolsForTurn(
        this.params.getRawConversationHistory(),
        params.sessionId,
        params.turnId
      );
      offered = prepared.offeredToolNames;
      reminder = prepared.reminder;
      collectStarted();
      const announcement = this.planCatalogAnnouncement(
        history.slice(resolveSummarySuffixStart(history, this.lastSummaryRef)),
        prepared
      );
      if (announcement !== null) {
        await this.appendLlmOnlyContextMessage(
          `tool-catalog-update-${generateUUID()}`,
          announcement
        );
      }
    } catch (error) {
      logWarn('[Agent] Failed to announce the settled tool catalog', {
        sessionId: params.sessionId,
        cause: error,
      });
      collectStarted();
      return { ...unchanged, pending: [...pending, ...started] };
    }
    return {
      offered,
      observed,
      reminder,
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
      const isOwningSessionCurrent = () =>
        owningSessionId !== null &&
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
      await this.appendLlmOnlyContextMessage(
        `mcp-auth-status-${generateUUID()}`,
        text
      );
      // Recorded only after the durable write: a thrown append must not arm
      // the skip and strand an unannounced state until the next fingerprint
      // change.
      this.lastMcpAuthPlanFingerprint = fingerprint;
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
