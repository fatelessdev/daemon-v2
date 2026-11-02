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

import {
  MissionV2SessionKind,
  SESSION_TAG_BTW_FORK,
  convertMessageEventToFactoryDroidMessage,
  type MissionV2AgentModelSettings,
  type MissionV2SessionTagMetadata,
} from '@factory/common/session';
import { DroidMode, DroidSubMode } from '@factory/common/shared';
import { DroidEvent, type PendingPermission } from '@factory/daemon-sdk';
import { LLMError } from '@factory/droid-core/llms/errors';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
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
  type LoadSessionRequest,
  type LoadSessionResult,
  type AddUserMessageRequest,
  type AppendMessagesRequest,
  type ResolveQueuedUserMessageRequest,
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
  type ForkSessionRequest,
  type RenameSessionRequest,
  type WarmupCacheRequest,
  type KillBackgroundProcessRequest,
  type SandboxStatus,
  ProgressLogEntryType,
  SessionTitleUpdateType,
  WorkerFailureReason,
} from '@factory/droid-sdk-core/protocol/droid';
import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';
import {
  SESSION_TAG_REWIND,
  SESSION_TAG_REWIND_SOURCE_METADATA_KEY,
  SessionOrigin,
} from '@factory/droid-sdk-core/protocol/session';
import {
  Base64ImageSource,
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyMode,
  JsonRpcBaseResponseFailure,
  JsonRpcError,
  JsonRpcErrorCode,
  JsonRpcInternalErrorReason,
  type InternalErrorData,
  type JsonRpcMessage,
  AutonomyLevel,
  DroidInteractionMode,
  JsonRpcBaseResponseSchema,
  type TraceContextMeta,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  getRequestAttributionLogContext,
  logException,
  logInfo,
  logWarn,
  Metrics,
  runRequestStore,
} from '@factory/logging';
import {
  AuthenticationError,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { OtelTracing, SpanName, SpanAttribute } from '@factory/logging/tracing';
import { resolveInteractionSettingsWithLegacyFallback } from '@factory/utils';
import {
  getAllowedAutonomyLevels,
  hasDecoupledInteractionSettings,
} from '@factory/utils/autonomy';
import { isHostResourceErrno } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { isMcpToolAllowedByConfig } from '@factory/utils/mcp';
import { tryExtractSessionId } from '@factory/utils/protocol';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
  getSubagentCallingMetadata,
  hasExecSessionTag,
  hasMissionV2SessionTag,
  hasSubagentSessionTag,
  setMissionV2AgentModelSettings,
} from '@factory/utils/session';

import { JsonRpcProtocolAdapter } from '@/adapters/JsonRpcProtocolAdapter';
import { PermissionRequestHandler } from '@/agent/PermissionRequestHandler';
import {
  execSelectionMayIncludeConnectorTools,
  prepareSessionTurnContext,
} from '@/agent/tools';
import type {
  ApprovedSpecNewSessionPayload,
  PermissionResponse,
  ToolConfirmationBatch,
} from '@/agent/types';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { resolveDeferredPromptFromRawText } from '@/commands/deferredPromptResolution';
import { OutputFormat } from '@/commands/enums';
import { getRegistryServers } from '@/commands/mcp/registry/servers';
import {
  createExecAllowedToolIdsProvider,
  resolveToolSelection,
} from '@/commands/resolveToolSelection';
import {
  SessionController,
  getSessionController,
  resetSessionController,
  type SessionSettings,
} from '@/controllers/SessionController';
import {
  lateToolCatalogTurnId,
  takeLateToolCatalogWake,
} from '@/core/lateToolCatalogWake';
import type { LateToolCatalogWakeTurn } from '@/core/types';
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
  WorkerShutdownMode,
} from '@/exec/enums';
import {
  convertAttachmentsToBase64Images,
  convertBase64ImagesToStoredAttachments,
  getImageMediaTypeFromPath,
} from '@/exec/imageAttachments';
import {
  buildMcpStatusLlmContext,
  buildMcpStatusNoticeKey,
  buildMcpStatusNotification,
  buildMcpStatusSystemNotice,
  isMcpStatusSettled,
  shouldReannounceMcpStatusNotice,
  setupMcpStatusListeners,
} from '@/exec/mcpStatusHandler';
import {
  countOwedBackgroundWork,
  createOwedWorkSettlement,
  createOwedWorkSources,
  createTurnArrivalSignal,
  getOneShotCompletionOutcomeTimeoutMs,
} from '@/exec/owedWork';
import {
  emitAgentTurnCompletedNotification,
  getMainTurnExitCode,
  resolveResumedTurnId,
  resumeAgentWithSession,
  runAgentWithSession,
  waitForOwedWorkAfterMainTurn,
} from '@/exec/sharedAgentRunner';
import type {
  JsonRpcStreamingExecRunnerOptions,
  McpStatusListenerHandle,
  OneShotJsonRpcExecParams,
  OwedWorkTurnQueue,
  OwedWorkTurnResult,
} from '@/exec/types';
import { JsonRpcWireCloseReason } from '@/exec/wire/enums';
import { StdioWire } from '@/exec/wire/StdioWire';
import type { JsonRpcWire, JsonRpcWireCloseEvent } from '@/exec/wire/types';
import { WorkerLifecycle } from '@/exec/workerLifecycle';
import { resolveSessionSystemPrompt } from '@/hooks/buildSystemMessageBlocks';
import { HookEventName, IdeConnectionStatus } from '@/hooks/enums';
import { createDetachedSpecHandoffSession } from '@/hooks/spec-mode/createSpecImplementationSession';
import { getExecSystemPrompt, getSystemPrompt } from '@/hooks/systemPrompt';
import type { IdeContextState } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type { McpToolListRejection } from '@/mcp/enums';
import {
  getAvailableModelsForResponse,
  listModels as listAvailableModels,
} from '@/models/availability';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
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
import { AgentCrashSignal, AgentProcessHostKind } from '@/runtime/agent/enums';
import type { AgentProcessHost } from '@/runtime/agent/types';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import {
  BTW_FORK_COPY_BOUNDARY,
  BTW_FORK_SESSION_OPTIONS,
} from '@/services/btw/constants';
import { chatSettingsCatalogService } from '@/services/ChatSettingsCatalogService';
import { getContextStats } from '@/services/contextStats';
import {
  getConversationStateManager,
  getResumablePendingToolItems,
} from '@/services/ConversationStateManager';
import {
  consumeCancelledSessionTurnDelivery,
  registerLocalSessionTurnHost,
} from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { SessionTurnMessage } from '@/services/daemon/types';
import { shouldAutoRejectPermissionRequest } from '@/services/delegatedSession/detection';
import { maybeAutoRejectDelegatedPermission } from '@/services/delegatedSession/permissionGate';
import { renameDroid, stopDroid } from '@/services/droids-view/droidActions';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { ProcessCleanupTrigger } from '@/services/enums';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getFolderTrustService } from '@/services/FolderTrustService';
import {
  executeHooksWithDisplay,
  getHookAdditionalContext,
  isUserPromptSubmitBlock,
} from '@/services/hook-utils';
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
import {
  getOrchestratorSystemPrompt,
  getWorkerSystemPrompt,
} from '@/services/mission/prompts';
import {
  getDecompSessionTypeFromTags,
  getMissionSessionTagMetadata,
  isDelegatedTurnExitSession,
  isMissionWorkerSession,
  upsertMissionSessionTag,
} from '@/services/mission/sessionTags';
import { readMissionAgentModelSettings } from '@/services/mission-v2/agents';
import { registerLocalMissionRecipient } from '@/services/mission-v2/localRecipients';
import { abortActiveModelInit, initModel } from '@/services/modelInit';
import { processTracker } from '@/services/ProcessTracker';
import {
  cancelAllPromptCachePromotions,
  cancelPromptCachePromotion,
  clearPromptCachePromotion,
} from '@/services/promptCachePromotion';
import { getSandboxService } from '@/services/SandboxService';
import {
  getPermissionModeString,
  getSessionService,
} from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getSkillsManagerService } from '@/services/SkillsManagerService';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import {
  getSubagentInvocationSummariesForParent,
  getUnfinishedTaskInvocationsForParent,
} from '@/services/task-invocations/taskInvocationStore';
import { getTerminalService } from '@/services/TerminalService';
import type { ForkSessionOptions } from '@/services/types';
import { PreTurnStep, PreTurnStepOutcome } from '@/telemetry/agent/enums';
import { recordPreTurnStep } from '@/telemetry/agentTurnMetrics';
import { getCliExecTraceContext } from '@/telemetry/system/CliExecTrace';
import { connectorToolRegistryEvents } from '@/tools/executors/client/connectors/connector-tool-registry';
import { CONNECTOR_TOOLS_CHANGED } from '@/tools/executors/client/connectors/constants';
import { ConnectorCatalogWaitOutcome } from '@/tools/executors/client/connectors/enums';
import {
  connectorToolsTurnWait,
  prepareConnectorToolsForTurn,
} from '@/tools/executors/client/connectors/reminder';
import type { ConnectorCatalogTurnResolution } from '@/tools/executors/client/connectors/types';
import { configureStructuredOutputTool } from '@/tools/structuredOutput';
import type { QueuedUserMessageRunParams } from '@/types/types';
import {
  classifyAgentTurnCompletionReason,
  isSuccessfulTurnCompletionReason,
} from '@/utils/agentTurnCompletion';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { hasPendingStandardRestore } from '@/utils/droidCoreOverageRouting';
import { ShutdownTrigger } from '@/utils/enums';
import { SessionNotFoundError } from '@/utils/errors';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { initializeCliHostIdentity } from '@/utils/initializeCliHostIdentity';
import { persistSystem } from '@/utils/messages/persistSystem';
import {
  getClientSessionMessageWindow,
  resolveQueuePlacement,
} from '@/utils/messageUtils';
import { resolveRequestedModelId } from '@/utils/modelResolution';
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
import { serializeSessionTagsForLog } from '@/utils/systemInfo';
import { buildToolCatalogResponse } from '@/utils/toolCatalog';
import { generateUUID } from '@/utils/uuid';

import type { McpServerConfig } from '@factory/common/settings';
import type { SessionLocation } from '@factory/droid-sdk-core/protocol/session';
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

function mergeAdditionalToolIds(params: {
  additionalToolIds?: string[];
  enabledToolIds?: string[];
}): string[] | undefined {
  if (
    params.additionalToolIds === undefined &&
    params.enabledToolIds === undefined
  ) {
    return undefined;
  }

  return Array.from(
    new Set([
      ...(params.enabledToolIds ?? []),
      ...(params.additionalToolIds ?? []),
    ])
  );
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
 * Provider tool-call ids name background completions and repeat across the
 * sessions one runner hosts, so a completed stable turn is keyed by session.
 */
function stableTurnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

type AcceptedAddUserMessageRequest = Omit<AddUserMessageRequest, 'params'> & {
  params: AddUserMessageRequest['params'] & { messageId: string };
  /**
   * Set only by this process's turn host for a tool-catalog wake. Requests
   * parsed off the wire never carry it, so no client-chosen message id can
   * run as a wake.
   */
  lateToolCatalogWake?: LateToolCatalogWakeTurn;
};

type DeferredPromptNotice = { content: string; visibility: MessageVisibility };

type ResolvedUserMessage = {
  params: AcceptedAddUserMessageRequest['params'];
  /** Set for a state-only command, whose notices follow its stored message. */
  publishSystemMessages?: (meta?: { requestId: string }) => void;
};

/**
 * How often the pre-turn readiness gate re-reads MCP status and the
 * connector memo while a leg holds the turn.
 */
const MCP_READINESS_POLL_INTERVAL_MS = 250;

/**
 * One readiness poll: resolves after `ms` or as soon as `settled` settles,
 * whichever comes first, never throwing. `withTimeout` clears its timer
 * when the promise wins, so a poll cut short leaves no timer behind.
 */
function readinessPoll(settled: Promise<unknown>, ms: number): Promise<void> {
  return withTimeout(settled, ms).then(
    () => {},
    () => {}
  );
}

/** What the pre-turn window hands to the agent turn. */
type PreparedUserTurn = {
  /** The current session read after image preparation and before file processing: the one the files and the turn persist to. */
  sessionId: string;
  prompt: string;
  hookContext: string | undefined;
  compressedImages: Base64ImageSource[];
  processedFiles: Awaited<
    ReturnType<SessionController['processFileAttachments']>
  >;
};

function persistNotices(
  notices: readonly DeferredPromptNotice[],
  meta?: { requestId: string }
): void {
  notices.forEach((notice, index) => {
    persistSystem(
      (action) => getConversationStateManager().updateAction(action),
      notice.content,
      notice.visibility,
      index === 0 ? meta : undefined
    );
  });
}

type QueuedItem =
  | { kind: 'message'; request: AcceptedAddUserMessageRequest }
  // Runner-internal owed background work. Drains and executes like a
  // message, but user queue surfaces (load_session.queuedMessages,
  // RESOLVE_QUEUED_USER_MESSAGE) key on kind 'message' and must never see
  // it: deleting the queued copy would strand its pending delivery, whose
  // settle loop deliberately has no deadline.
  | { kind: 'background_completion'; request: AcceptedAddUserMessageRequest }
  | { kind: 'resume_pending_tools' }
  | { kind: 'mission_handoff_nudge' };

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
 * On a signal-driven exit, the `tool-processes` shutdown hook kills the active
 * tool, which lets the in-progress turn settle and emit its
 * `agent_turn_completed` notification. Bound how long the flush hook waits for
 * that settle before flushing stdout so a stuck turn can't stall exit.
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
 * Coordinator budget for the flush hook: the settle wait above plus room to
 * emit the fallback completion (durable outcome persistence retries) and
 * flush stdout. With the same budget as the settle wait, an unsettled turn
 * would burn the whole allowance waiting and the coordinator would abandon
 * the hook before the notification ever reached stdout.
 */
const TURN_COMPLETION_FLUSH_HOOK_TIMEOUT_MS =
  TURN_COMPLETION_SETTLE_TIMEOUT_MS + 5000;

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

  private activeTurnId: string | undefined;

  /** Stable turn ID to request ID; admission survives queue drain until commit. */
  private readonly admittedTurnRequests = new Map<string, string>();

  /** Stable turn keys (see stableTurnKey) with a durable outcome, oldest first. */
  private readonly completedStableTurnIds = new Set<string>();

  private admittedTurnReconciliation: Promise<void> | null = null;

  private admittedTurnReconciliationRequested = false;

  private isProcessing = false;

  private compactionInProgress = false;

  /**
   * The item the queue processor is currently running. takeNextQueuedItem-
   * ForProcessing splices the item out of messageQueue, so queue inspection
   * alone cannot dedupe a marker that is mid-processing; the processor
   * tracks it here instead. Cleared by the processor loop's finally, which
   * is the single clearing site for queued-or-running dedupe.
   */
  private activeQueueItem: QueuedItem | null = null;

  private readonly workerLifecycle = new WorkerLifecycle();

  // Gate load_session behind in-flight initialize_session for the same ID.
  private initializingSessions = new Map<string, Promise<void>>();

  private pendingRequestCount = 0;

  private wireLineUnsubscribe: (() => void) | undefined;

  private wireCloseUnsubscribe: (() => void) | undefined;

  private resolveRun: (() => void) | undefined;

  private interruptAgent: (() => Promise<void>) | null = null;

  private pendingInterrupt = false;

  private isAgentLoopInProgress = false;

  private activeTurnSettledPromise: Promise<void> | null = null;

  private activeTurnSettledResolve: (() => void) | null = null;

  /**
   * This process is the live host of its paired-mode session, so background
   * Task completions owed to the session must be delivered here rather than
   * through the daemon client (which would load a second host for the same
   * session and race this process's transcript writes). Registered on
   * initialize/load, released on close/shutdown.
   */
  private sessionTurnHostRegistration: {
    sessionId: string;
    unregister: () => void;
  } | null = null;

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

  private activeInterruptPromise: Promise<void> | null = null;

  private wasInterrupted = false;

  private didReceiveProcessExitSignal = false;

  /**
   * Latched when the turn needed an answer (tool permission or AskUser) that
   * one-shot mode structurally cannot obtain. Turns the terminal reason into
   * `NoApproverAvailable` so the caller can tell "asked into the void" apart
   * from a real rejection or a model error.
   */
  private didFailForMissingApprover = false;

  /** Terminal reason of the most recent turn, used to derive the exit code. */
  private lastTurnCompletionReason: AgentTurnCompletionReason | undefined;

  /**
   * The first unsuccessful reason a turn ended on since a one-shot
   * completion turn's result was last read, so each failure is reported once.
   */
  private turnFailureSinceLastCheck: AgentTurnCompletionReason | undefined;

  private lastMcpStatusNoticeKey: string | undefined;

  /**
   * Servers whose unavailable-tools notice this session has already
   * persisted, so the session-establishment replay cannot duplicate a notice
   * the live listener (or an earlier replay) delivered. Per-session like
   * {@link lastMcpStatusNoticeKey}: cleared on initialize_session and
   * load_session.
   */
  private noticedToolsUnavailableServers = new Set<string>();

  // When enabled, every agent turn waits for MCP servers to reach a settled
  // status (bounded) before the LLM request starts, so MCP tools are available
  // from turn one. Callers whose first turn auto-submits (automation runs,
  // delegation autorun) opt in per-session via the initialize_session
  // `blockOnMcpLoad` param; users opt in via settings.json
  // (general.blockOnMcpLoad). Undefined means "defer to settings".
  private blockOnMcpLoad: boolean | undefined;

  private isBlockOnMcpLoadEnabled(): boolean {
    return this.blockOnMcpLoad ?? getSettingsService().getBlockOnMcpLoad();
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

  private takeQueuedItem(
    predicate: (item: QueuedItem) => boolean
  ): QueuedItem | null {
    const itemIndex = this.messageQueue.findIndex(predicate);
    if (itemIndex === -1) {
      return null;
    }

    const [item] = this.messageQueue.splice(itemIndex, 1);
    return item ?? null;
  }

  private takeQueuedMessage(
    predicate: (request: AcceptedAddUserMessageRequest) => boolean
  ): AcceptedAddUserMessageRequest | null {
    const item = this.takeQueuedItem(
      (queuedItem) =>
        queuedItem.kind === 'message' && predicate(queuedItem.request)
    );
    return item?.kind === 'message' ? item.request : null;
  }

  private drainQueuedMessagesMatching(
    predicate: (request: AcceptedAddUserMessageRequest) => boolean
  ): Extract<QueuedItem, { kind: 'message' | 'background_completion' }>[] {
    const drainedMessages: Extract<
      QueuedItem,
      { kind: 'message' | 'background_completion' }
    >[] = [];
    const remainingQueue: QueuedItem[] = [];

    for (const item of this.messageQueue) {
      // Background completions drain alongside user messages so a live turn
      // coalesces them; they are excluded only from user queue surfaces.
      if (
        (item.kind === 'message' || item.kind === 'background_completion') &&
        predicate(item.request)
      ) {
        drainedMessages.push(item);
      } else {
        remainingQueue.push(item);
      }
    }

    this.messageQueue = remainingQueue;
    return drainedMessages;
  }

  private drainInterruptibleQueuedMessages(): AcceptedAddUserMessageRequest[] {
    const drainedMessages = this.drainQueuedMessagesMatching(
      (request) => !request.params.skipAgentLoop
    );
    this.messageQueue = this.messageQueue.filter(
      (item) => item.kind === 'message'
    );
    return drainedMessages.map((item) => item.request);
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
    return {
      kind: 'message',
      request: {
        ...item.request,
        params,
      },
    };
  }

  private async toDrainedQueuedUserMessage(
    req: AcceptedAddUserMessageRequest
  ): Promise<QueuedUserMessageRunParams | null> {
    const resolved = await this.resolveDeferredUserMessageParams(
      req.params,
      req.id
    );
    // Drained state-only commands have no user message to confirm. The first
    // notice carries the request id so clients learn the queued copy was
    // consumed, as the failure notice below does.
    resolved?.publishSystemMessages?.({ requestId: req.id });
    // Mid-turn, a state-only command has already taken effect; injecting its
    // text into the running turn would only confuse the model.
    if (
      !resolved ||
      (resolved.params.skipAgentLoop && !req.params.skipAgentLoop)
    ) {
      return null;
    }

    const {
      queuePlacement: _queuePlacement,
      images,
      imagePaths,
      files,
      ...params
    } = resolved.params;
    const sessionId = this.sessionController.getSessionId();
    const processedFiles = sessionId
      ? await this.sessionController.processFileAttachments(sessionId, files)
      : files;
    const compressedImages = await this.getImagesForLLM({
      images,
      imagePaths,
    });

    return {
      ...params,
      images: await convertBase64ImagesToStoredAttachments(compressedImages),
      files: processedFiles,
      requestId: req.id,
      ...(req.lateToolCatalogWake
        ? { lateToolCatalogWake: req.lateToolCatalogWake }
        : {}),
    };
  }

  private async resolveDeferredUserMessageParams(
    params: AcceptedAddUserMessageRequest['params'],
    requestId: string
  ): Promise<ResolvedUserMessage | null> {
    // System and LLM-only turns (background Task/Execute completions, Script results) embed subagent or command output, which can mention `/name` in prose; this shouldn't activate the command.
    if (
      params.skipAgentLoop ||
      params.role === MessageRole.System ||
      params.visibility === MessageVisibility.LLMOnly
    ) {
      return { params };
    }

    const rawText = params.text.trim();
    const notices: DeferredPromptNotice[] = [];
    const result = await resolveDeferredPromptFromRawText(rawText, {
      addEphemeralSystemMessage: (content, options) => {
        notices.push({
          content,
          visibility: options?.visibility ?? MessageVisibility.UserOnly,
        });
      },
    });

    // Confirm the optimistic user row before publishing a state-only command's
    // notices. Inserting a notice before that row forces Ink to replay Static.
    if (
      result.status === 'resolved' &&
      result.result.shouldRunAgent === false
    ) {
      return {
        params: { ...params, skipAgentLoop: true },
        publishSystemMessages: (meta) => persistNotices(notices, meta),
      };
    }

    if (result.status !== 'resolved') {
      persistNotices(notices);
    }
    if (result.status === 'unresolved') {
      return { params };
    }

    if (result.status === 'failed') {
      persistSystem(
        (action) => getConversationStateManager().updateAction(action),
        result.message,
        MessageVisibility.UserOnly,
        { requestId }
      );
      return null;
    }

    this.persistNoticesAfterUserMessage(requestId, notices);
    return { params: { ...params, text: result.result.messageText } };
  }

  /**
   * Resolution notices (e.g. "Skill activated") describe the prompt, so they
   * must land after it in both the transcript and live history. Resolution
   * runs before the agent loop stores the prompt, so the notices wait for two
   * signals: MessageCreated confirms the prompt was stored, and UserMessage
   * fires once it is in live history (a drained queued prompt is stored before
   * it enters live history). UserMessage alone is not enough, because it also
   * fires after a failed append.
   */
  private persistNoticesAfterUserMessage(
    requestId: string,
    notices: readonly DeferredPromptNotice[]
  ): void {
    if (notices.length === 0) {
      return;
    }
    let stored = false;
    const onStored = (payload: { requestId?: string }) => {
      if (payload.requestId === requestId) {
        stored = true;
      }
    };
    const onPublished = (payload: { requestId?: string }) => {
      if (payload.requestId !== requestId) {
        return;
      }
      this.pendingNoticeListeners.get(requestId)?.();
      if (stored) {
        persistNotices(notices);
      }
    };
    const stopListening = () => {
      agentEventBus.off(AgentEvent.MessageCreated, onStored);
      agentEventBus.off(AgentEvent.UserMessage, onPublished);
      this.pendingNoticeListeners.delete(requestId);
    };
    this.pendingNoticeListeners.set(requestId, stopListening);
    agentEventBus.on(AgentEvent.MessageCreated, onStored);
    agentEventBus.on(AgentEvent.UserMessage, onPublished);
  }

  /**
   * A resolved message is published within the turn that processes it, so any
   * notice still pending once processing ends belongs to a message that never
   * reached the transcript.
   */
  private discardPendingNotices(): void {
    for (const stopListening of this.pendingNoticeListeners.values()) {
      stopListening();
    }
  }

  private readonly pendingNoticeListeners = new Map<string, () => void>();

  private mcpStatusHandle: McpStatusListenerHandle | null = null;

  private mcpAuthEventCleanup: (() => void) | null = null;

  private mcpToolRefreshCleanup: (() => void) | null = null;

  private mcpToolsUnavailableCleanup: (() => void) | null = null;

  private mcpListenerService: ReturnType<typeof getMcpService> | null = null;

  private connectorToolRefreshCleanup: (() => void) | null = null;

  private oneShotAskUserCleanup: (() => void) | null = null;

  private associatedPermissionCleanup: (() => void) | null = null;

  private ideInitPromise: Promise<void> | null = null;

  private ideState: IdeContextState = {
    activeFile: null,
    activeFileSelection: null,
    openFiles: [],
    diagnostics: {},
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
      this.wire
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
    // already killed and the turn can settle.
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
  private async waitForActiveTurnToSettle(
    timeoutMs = TURN_COMPLETION_SETTLE_TIMEOUT_MS
  ): Promise<void> {
    const settled = this.activeTurnSettledPromise;
    if (!settled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([settled, cap]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async flushTurnCompletionBeforeExit(): Promise<void> {
    await this.waitForActiveTurnToSettle();
    // A turn that outlives the settle wait (e.g. the post-kill LLM roundtrip
    // is still in flight) would otherwise exit without any completion on the
    // wire (same fallback as performShutdown's drain timeout). The shutdown
    // coordinator drains stdout before process.exit().
    await this.emitProcessExitCompletionForActiveTurn();
  }

  /**
   * Fallback for exit paths that may abandon a still-open turn: emit its
   * process-exit completion so a completion always reaches the wire. Safe to
   * call from racing exit paths: concurrent duplicates for the same turn are
   * joined in-process by emitAgentTurnCompletedNotification, and the durable
   * turn outcome dedupes a turn that already completed loop-side.
   */
  private async emitProcessExitCompletionForActiveTurn(): Promise<void> {
    const sessionId = this.sessionController.getSessionId();
    if (this.isAgentLoopInProgress && sessionId && this.activeTurnId) {
      await emitAgentTurnCompletedNotification({
        sessionId,
        reason: AgentTurnCompletionReason.ProcessExit,
        turnId: this.activeTurnId,
      });
    }
  }

  private subscribeToAssociatedPermissionRequests(sessionId: string): void {
    this.associatedPermissionCleanup?.();
    const daemonAdapter = getTuiDaemonAdapter();
    this.associatedPermissionCleanup =
      daemonAdapter.subscribeToPermissionRequests(
        sessionId,
        bindAgentRuntimeScope(async (permission: PendingPermission) => {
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
            // Resolve it locally instead: approve when the run opted out of
            // confirmations, otherwise fail the turn exactly as the parent's
            // own prompts do.
            if (this.oneShotParams) {
              const outcome = getExecRuntimeConfig().getSkipAllConfirmations()
                ? ToolConfirmationOutcome.ProceedOnce
                : this.failTurnWithoutApprover(
                    MissingApproverSource.SubagentToolPermission
                  ).outcome;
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
      this.ideInitPromise = this.initializeIdeConnection();
    }

    return new Promise<void>((resolve) => {
      this.resolveRun = resolve;
      if (this.oneShotParams) {
        // No stdin reader: there is no JSON-RPC peer to read from, and
        // attaching one would keep the process alive after the turn ends.
        this.setupOneShotAskUserGuard();
        this.setupOneShotWireHandler(resolve);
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
      sources: createOwedWorkSources({ sessionId, deliveredMessageIds }),
      processHost: this.processHost,
    });
    let completionTurns:
      | ReturnType<JsonRpcStreamingExecRunner['hostOneShotCompletionTurns']>
      | undefined;

    try {
      const { hostId } = await initializeCliHostIdentity();

      const initialized = await this.executeRequest({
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
        },
      });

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
        // Mirrors processRequestQueue: the shutdown path needs a turn id to
        // attribute a forced terminal notification to.
        this.activeTurnId = turnId;
        await this.executeRequest({
          ...this.oneShotEnvelope(),
          id: generateUUID(),
          method: DroidServerMethod.ADD_USER_MESSAGE,
          params: {
            messageId: turnId,
            text: params.prompt,
          },
        });
      }
    } catch (error) {
      // executeRequest already emitted a JSON-RPC error response and a
      // terminal notification for the turn; this only guards the exit path.
      logException(error, '[Daemon] JSON-RPC one-shot turn failed');
      this.lastTurnCompletionReason ??= AgentTurnCompletionReason.Error;
    } finally {
      this.activeTurnId = undefined;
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
            host: { sessionId, turns: completionTurns.turns },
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
    const unregisterTurnHost = registerLocalSessionTurnHost(sessionId, {
      deliverTurn: (turn) =>
        this.admitBackgroundCompletionTurn(sessionId, turn).promise,
      cancelTurn: (messageId) => this.cancelBackgroundCompletionTurn(messageId),
    });
    // The same trap for Missions 2.0 messages: an agent this process's daemon
    // core hosts that messages a lead this exec runs would otherwise reach a
    // copy of the lead the core loads from disk. Only a process-owned exec:
    // an in-process host (the TUI's lead, an in-process agent) is in the
    // core's registry already.
    const unregisterMissionRecipient = this.ownsProcess
      ? registerLocalMissionRecipient(sessionId, async ({ text, sender }) => {
          this.enqueueRequest({
            ...this.oneShotEnvelope(),
            id: `mission-message-${generateUUID()}`,
            method: DroidServerMethod.ADD_USER_MESSAGE,
            params: { sessionId, messageId: generateUUID(), text, sender },
          });
        })
      : undefined;
    this.sessionTurnHostRegistration = {
      sessionId,
      unregister: () => {
        unregisterTurnHost();
        unregisterMissionRecipient?.();
      },
    };
  }

  private unregisterSessionTurnHost(): void {
    const registration = this.sessionTurnHostRegistration;
    this.sessionTurnHostRegistration = null;
    registration?.unregister();
    // Without a host, a wake that settles now would be enqueued through the
    // daemon and dropped at its turn start in whichever worker loads next.
    if (registration) takeLateToolCatalogWake(registration.sessionId);
    // This process no longer hosts the session; reject so the injector's
    // retry lands on the daemon path and the next live host instead.
    this.rejectPendingCompletionDeliveries(
      new MetaError(
        'Session turn host unregistered before background completion settled'
      )
    );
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
      this.takeQueuedItem(
        (item) =>
          item.kind === 'background_completion' &&
          item.request.params.messageId === delivery.messageId
      );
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
    if (this.admittedTurnRequests.has(turnId)) {
      return StableTurnAdmission.Admitted;
    }
    return StableTurnAdmission.Unknown;
  }

  /** An owed background completion as a queued end-of-turn user message. */
  private buildBackgroundCompletionQueueItem(
    turn: SessionTurnMessage
  ): Extract<QueuedItem, { kind: 'background_completion' }> {
    return {
      kind: 'background_completion',
      request: {
        ...this.oneShotEnvelope(),
        id: turn.messageId,
        method: DroidServerMethod.ADD_USER_MESSAGE,
        params: {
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
        },
        ...(turn.lateToolCatalogWake
          ? { lateToolCatalogWake: turn.lateToolCatalogWake }
          : {}),
      },
    };
  }

  /**
   * Whether a turn is this process's own queued completion, which has no
   * originating client request. A waiterOnly entry's turn is a client's
   * add_user_message, which still gets its error response.
   */
  private isSyntheticCompletionTurn(turnId: string): boolean {
    const entry = this.pendingCompletionDeliveries.get(turnId);
    return entry !== undefined && !entry.waiterOnly;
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
      this.messageQueue.push(this.buildBackgroundCompletionQueueItem(turn));
      if (!this.isProcessing && !this.completionQueueKicksDeferred) {
        void this.processRequestQueue();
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

    this.unregisterSessionTurnHost();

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
          async ({ childSessionId, machineId }) => {
            await daemonAdapter
              .closeSession(childSessionId, machineId)
              .catch((error) => {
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
      // Fence live Script evaluations before killing tracked processes: a
      // taskkilled worker dies mid-persist and its run's durable state lands
      // as 'failed' instead of 'cancelled' (Windows surfaces the pipe EOF
      // first). shutdown() aborts the evaluations and awaits their settled
      // state, so the kill below only reaps processes whose runs are already
      // recorded. Idempotent with the coordinator's repl-runs hook, and a
      // no-op when no Script ever ran in this process.
      await getScriptRunsIfStarted()
        ?.shutdown()
        .catch((error) => {
          logWarn('[Daemon] JSON-RPC failed to fence Script runs on shutdown', {
            error: error instanceof Error ? error.message : String(error),
          });
        });

      // Kill all tracked Execute tool processes (vitest, pnpm, etc.)
      logInfo('[Daemon] JSON-RPC stop() called - killing tracked processes', {
        sessionId: this.sessionController.getSessionId() ?? undefined,
        type: getDecompSessionTypeFromTags(
          getSessionService().getCurrentSessionTags()
        ),
        count: processTracker.getTrackedToolCount(),
      });
      await processTracker.killAllProcesses(
        'SIGTERM',
        ProcessCleanupTrigger.SessionClose
      );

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
      // any pending one-hour write unreadable by the next request.
      cancelAllPromptCachePromotions();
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
      cancelAllPromptCachePromotions();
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
        onDiagnosticsChange: (filePath, diagnostics) => {
          this.ideState = {
            ...this.ideState,
            diagnostics: {
              ...this.ideState.diagnostics,
              [filePath]: diagnostics,
            },
          };
        },
        onDisconnect: () => {
          this.ideState = {
            activeFile: null,
            activeFileSelection: null,
            openFiles: [],
            diagnostics: {},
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
    if (request.method === DroidServerMethod.ADD_USER_MESSAGE) {
      this.enqueueRequest(request);
      return;
    }

    void this.executeRequest(request);
  }

  /**
   * Enqueue user message request for sequential processing
   */
  private enqueueRequest(request: AddUserMessageRequest): void {
    try {
      const sessionId = this.sessionController.getSessionId();
      if (sessionId) {
        cancelPromptCachePromotion(sessionId);
      }
      let queuedRequest: AcceptedAddUserMessageRequest = {
        ...request,
        params: {
          ...request.params,
          messageId: request.params.messageId ?? generateUUID(),
        },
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
        this.protocolAdapter.emitResponse(request.id, {});
        if (admission === StableTurnAdmission.Completed && sessionId) {
          void this.replayCompletedUserMessage({
            sessionId,
            turnId: stableTurnId,
            requestId: request.id,
          }).catch((error) => {
            logWarn(
              '[Daemon] JSON-RPC failed to replay completed user message',
              {
                cause: error,
              }
            );
            agentEventBus.emit(AgentEvent.QueuedMessagesDiscarded, {
              text: request.params.text,
              requestId: request.id,
            });
          });
        }
        logInfo('[Daemon] JSON-RPC stable user turn already admitted', {
          sessionId: this.sessionController.getSessionId() ?? undefined,
          messageId: stableTurnId,
          state: admission,
        });
        return;
      }
      this.admittedTurnRequests.set(stableTurnId, request.id);
      this.reconcileAdmittedTurnIds();

      this.messageQueue.push({ kind: 'message', request: queuedRequest });

      if (!this.isProcessing && !this.compactionInProgress) {
        void this.processRequestQueue();
      }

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
   * The outcome was read for `admittedRequestId`; a host switch during the
   * read can admit another session's turn under the same id, which stays.
   */
  private markStableTurnCompleted(
    sessionId: string,
    turnId: string,
    admittedRequestId: string | undefined
  ): void {
    if (this.admittedTurnRequests.get(turnId) === admittedRequestId) {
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

    const reconciliation = Promise.all(
      [...this.admittedTurnRequests].map(async ([turnId, requestId]) => ({
        turnId,
        requestId,
        completed: await getSessionService().hasAgentTurnOutcome({
          sessionId,
          turnId,
        }),
      }))
    )
      .then((outcomes) => {
        for (const { completed, turnId, requestId } of outcomes) {
          if (!completed) continue;
          this.markStableTurnCompleted(sessionId, turnId, requestId);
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

  private async replayCompletedUserMessage({
    sessionId,
    turnId,
    requestId,
  }: {
    sessionId: string;
    turnId: string;
    requestId: string;
  }): Promise<void> {
    const event = await getSessionService().getUserMessageEventById(
      sessionId,
      turnId
    );
    if (event) {
      agentEventBus.emit(AgentEvent.MessageCreated, {
        message: convertMessageEventToFactoryDroidMessage(event),
        sessionId,
        requestId,
      });
    } else {
      agentEventBus.emit(AgentEvent.QueuedMessagesDiscarded, {
        text: '',
        requestId,
      });
    }
  }

  private async consumeCompletedUserMessage(
    request: AcceptedAddUserMessageRequest
  ): Promise<boolean> {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return false;

    const turnId = request.params.messageId;
    try {
      const completed =
        this.completedStableTurnIds.has(stableTurnKey(sessionId, turnId)) ||
        (await getSessionService().hasAgentTurnOutcome({ sessionId, turnId }));
      if (!completed) return false;

      this.markStableTurnCompleted(sessionId, turnId, request.id);
      await this.replayCompletedUserMessage({
        sessionId,
        turnId,
        requestId: request.id,
      });
    } catch (error) {
      logWarn('[Daemon] JSON-RPC failed to check completed user turn', {
        cause: error,
      });
      agentEventBus.emit(AgentEvent.QueuedMessagesDiscarded, {
        text: request.params.text,
        requestId: request.id,
      });
    }
    return true;
  }

  /**
   * A local completion copy can be queued after its turn already ran: an
   * interrupt rejects the delivery of a completion that is already running,
   * and the injector's retry can land before the cancelled turn saves its
   * outcome. Drop that copy and settle its delivery instead of running it.
   */
  private async consumeRecordedCompletionTurn(
    request: AcceptedAddUserMessageRequest
  ): Promise<boolean> {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return false;

    const turnId = request.params.messageId;
    // Taken before the read: a host switch during it rejects this delivery
    // and can admit another session's completion under the same id, whose
    // outcome this read says nothing about.
    const delivery = this.pendingCompletionDeliveries.get(turnId);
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
    if (delivery) this.settleCompletionDelivery(delivery);
    return true;
  }

  /** Process queued items without overlapping an active agent loop. */
  private async processRequestQueue(): Promise<void> {
    this.isProcessing = true;

    while (
      !this.workerLifecycle.isShuttingDown &&
      !this.isAgentLoopInProgress &&
      !this.compactionInProgress
    ) {
      const item = this.takeNextQueuedItemForProcessing();
      if (!item) {
        break;
      }

      this.activeQueueItem = item;
      try {
        if (item.kind === 'resume_pending_tools') {
          const requestTask = this.processResumePendingTools();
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
            await this.processMissionHandoffNudge();
          } catch (error) {
            logException(
              error,
              '[Daemon] JSON-RPC error in handoff nudge queue item'
            );
          }
          continue;
        }

        if (
          item.kind === 'message' &&
          (await this.consumeCompletedUserMessage(item.request))
        ) {
          continue;
        }
        if (
          item.kind === 'background_completion' &&
          (await this.consumeRecordedCompletionTurn(item.request))
        ) {
          continue;
        }

        this.activeTurnId = item.request.params.messageId;
        const requestTask = this.executeRequest(item.request).then(() => {});
        this.workerLifecycle.setActiveRequest(requestTask);
        try {
          await requestTask;
        } catch (error) {
          logException(
            error,
            '[Daemon] JSON-RPC error in request queue processing'
          );
          // Capture before the failure notification: its outcome stamp can
          // settle the delivery and drop the map entry mid-await.
          const isSyntheticCompletionTurn = this.isSyntheticCompletionTurn(
            item.request.params.messageId
          );
          await this.notifyAcceptedMessageFailure(
            error,
            item.request.params.messageId
          );
          // Synthetic completion turns have no originating client request, so
          // emitting an error response for their id would hand the paired
          // client a reply to a request it never sent.
          if (!isSyntheticCompletionTurn) {
            this.emitError(item.request.id, {
              code: JsonRpcErrorCode.INTERNAL_ERROR,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          this.activeTurnId = undefined;
          this.workerLifecycle.clearActiveRequest(requestTask);
          this.reconcileAdmittedTurnIds();
        }
      } finally {
        this.activeQueueItem = null;
      }
    }

    this.isProcessing = false;
    if (!this.isAgentLoopInProgress && this.interruptAgent === null) {
      this.pendingInterrupt = false;
    }
  }

  /**
   * Drain all queued ADD_USER_MESSAGE requests for mid-loop injection.
   * Returns null if no messages are queued.
   * Drained messages are removed from the queue so they won't be re-processed
   * by processRequestQueue.
   */
  private async drainQueuedMessages(): Promise<
    QueuedUserMessageRunParams[] | null
  > {
    if (this.messageQueue.length === 0) return null;

    const drainedMessages = this.drainQueuedMessagesMatching(
      (request) =>
        resolveQueuePlacement(request.params.queuePlacement) !==
        QueuePlacement.EndOfLoop
    );

    if (drainedMessages.length === 0) return null;

    const resolvedMessages = await Promise.all(
      drainedMessages.map(async (item) =>
        (item.kind === 'message' &&
          (await this.consumeCompletedUserMessage(item.request))) ||
        (item.kind === 'background_completion' &&
          (await this.consumeRecordedCompletionTurn(item.request)))
          ? null
          : this.toDrainedQueuedUserMessage(item.request)
      )
    );
    const validMessages = resolvedMessages.filter(
      (message): message is QueuedUserMessageRunParams => message !== null
    );

    if (validMessages.length === 0) return null;
    chatSettingsCatalogService.replace(
      validMessages.at(-1)?.chatSettingsCatalog
    );
    return validMessages;
  }

  /**
   * Drain one end-of-loop queued ADD_USER_MESSAGE request at the AgentLoop
   * Stop-hook boundary. Steering/resume items always take priority.
   */
  private async drainEndOfLoopQueuedMessage(): Promise<QueuedUserMessageRunParams | null> {
    if (this.messageQueue.some((item) => this.isProcessableQueuedItem(item))) {
      return null;
    }

    const request = this.takeQueuedMessage(
      (queuedRequest) =>
        resolveQueuePlacement(queuedRequest.params.queuePlacement) ===
        QueuePlacement.EndOfLoop
    );
    if (!request) {
      return null;
    }

    if (await this.consumeCompletedUserMessage(request)) return null;
    const message = await this.toDrainedQueuedUserMessage(request);
    if (message) {
      chatSettingsCatalogService.replace(message.chatSettingsCatalog);
    }
    return message;
  }

  private processResolveQueuedUserMessage(
    request: ResolveQueuedUserMessageRequest
  ): void {
    const queuedRequest = this.takeQueuedMessage(
      (item) => item.id === request.params.requestId
    );
    if (!queuedRequest) {
      this.protocolAdapter.emitResponse(request.id, {});
      return;
    }

    if (request.params.action === ResolveQueuedUserMessageAction.UpdateQueue) {
      const queuePlacement = resolveQueuePlacement(
        request.params.queuePlacement
      );
      this.messageQueue.unshift({
        kind: 'message',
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
      this.releaseAdmittedTurn(queuedRequest);
    }

    this.protocolAdapter.emitResponse(request.id, {});
  }

  /**
   * A queued message removed before it ran never gets a durable outcome, so
   * its admission ends here; otherwise every later copy of the same stable ID
   * is acked and dropped, or waited on, forever.
   */
  private releaseAdmittedTurn(request: AcceptedAddUserMessageRequest): void {
    this.admittedTurnRequests.delete(request.params.messageId);
  }

  /**
   * Drain queued ADD_USER_MESSAGE requests on interrupt and emit a
   * QUEUED_MESSAGES_DISCARDED notification with all drained steering prompt
   * text. End-of-loop queued prompts are removed from the executable daemon
   * queue, but remain paused in the client's SSM queue. Peer mission
   * sessions' messages stay queued as persist-only messages instead.
   */
  private drainQueueAndNotify(): void {
    // Queued background completions are owed work, not user steering: reject
    // their deliveries (the injector re-delivers) and drop their messages
    // before the drain, so the discarded-steering notice never carries
    // completion text and the delivery cannot wait forever on a turn that
    // will never run.
    this.rejectPendingCompletionDeliveries(
      new MetaError('Queued background completion discarded by interrupt')
    );
    if (this.messageQueue.length === 0) return;

    // A peer mission session's message is neither the user's steering to hand
    // back as a draft nor a reason for Stop to start another turn. It stays
    // queued as a persist-only message, in its place and without a placement,
    // so the interrupted turn's successor records it with its attribution the
    // way daemon-owned notices already are.
    this.messageQueue = this.messageQueue.map((item) => {
      if (
        item.kind !== 'message' ||
        item.request.params.sender === undefined ||
        item.request.params.skipAgentLoop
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
    const drainedMessages = this.drainInterruptibleQueuedMessages();
    for (const drainedMessage of drainedMessages) {
      this.releaseAdmittedTurn(drainedMessage);
    }

    if (drainedMessages.length === 0) return;

    // A loop tick is not the user's steering: an interrupt drops it (the
    // loop fires again at its next boundary) instead of restoring its prompt
    // into the composer, where Enter would send it as a user message.
    const steeringMessages = drainedMessages.filter(
      (drainedMessage) =>
        resolveQueuePlacement(drainedMessage.params.queuePlacement) !==
          QueuePlacement.EndOfLoop &&
        drainedMessage.params.userMessageSource !== SessionOrigin.Automation
    );
    const restoredSteeringText = steeringMessages
      .map((drainedMessage) => drainedMessage.params.text.trim())
      .filter(Boolean)
      .join('\n');
    const restoredSteeringCount = steeringMessages.length;
    const restoredRequestId =
      steeringMessages.length === 1 ? steeringMessages[0]?.id : undefined;

    logInfo('[Daemon] JSON-RPC drained queued messages on interrupt', {
      count: drainedMessages.length,
      totalMessages: restoredSteeringCount,
    });

    if (!restoredSteeringText && !restoredRequestId) return;

    agentEventBus.emit(AgentEvent.QueuedMessagesDiscarded, {
      text: restoredSteeringText,
      ...(restoredRequestId && { requestId: restoredRequestId }),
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
  private async executeRequest(request: ClientRequest): Promise<boolean> {
    const requestAttribution = request._meta?.requestAttribution;
    return await runRequestStore(
      requestAttribution
        ? getRequestAttributionLogContext(requestAttribution)
        : {},
      () => this.executeRequestInContext(request)
    );
  }

  private async executeRequestInContext(
    request: ClientRequest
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
      try {
        this.pendingRequestCount++;
        const sessionId = tryExtractSessionId(request.params);

        await OtelTracing.trace(
          SpanName.CLI_RPC_REQUEST,
          async (_span, rpcContext) => {
            switch (request.method) {
              case DroidServerMethod.INITIALIZE_SESSION:
                await this.handleInitializeSession(request);
                break;

              case DroidServerMethod.LOAD_SESSION:
                await this.handleLoadSession(request);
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

              case DroidServerMethod.INTERRUPT_SESSION:
                await this.handleInterruptSession(request);
                break;

              case DroidServerMethod.CLOSE_SESSION:
                await this.handleCloseSession(request);
                break;

              case DroidServerMethod.KILL_WORKER_SESSION:
                await this.handleKillWorkerSession(request);
                break;

              case DroidServerMethod.INTERRUPT_WORKER_SESSION:
                await this.handleInterruptWorkerSession(request);
                break;

              case DroidServerMethod.SEND_WORKER_MESSAGE:
                await this.handleSendWorkerMessage(request);
                break;

              case DroidServerMethod.STOP_AGENT_SESSION:
              case DroidServerMethod.RENAME_AGENT_SESSION:
                await this.handleAgentSessionAction(request);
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
        } else {
          logException(error, '[Daemon] JSON-RPC error processing request');
        }
        // Capture before the failure notification: its outcome stamp can
        // settle the delivery and drop the map entry mid-await.
        let isSyntheticCompletionTurn = false;
        if (request.method === DroidServerMethod.ADD_USER_MESSAGE) {
          const turnId = request.params.messageId;
          if (turnId) {
            isSyntheticCompletionTurn = this.isSyntheticCompletionTurn(turnId);
            await this.notifyAcceptedMessageFailure(error, turnId);
          }
        }
        // Synthetic completion turns have no originating client request, so
        // emitting an error response for their id would hand the paired
        // client a reply to a request it never sent.
        if (!isSyntheticCompletionTurn) {
          const isSessionNotFound = error instanceof SessionNotFoundError;
          this.emitError(request.id, {
            code: isSessionNotFound
              ? JsonRpcErrorCode.ENTITY_NOT_FOUND
              : JsonRpcErrorCode.INTERNAL_ERROR,
            message:
              error instanceof Error
                ? LLMError.getLocalDiagnosticMessage(error)
                : String(error),
            // Host resource exhaustion in this worker (disk full while writing
            // the session file) reaches the daemon's dispatch classifier only
            // through `data`; `message` is free text to it.
            ...(isHostResourceErrno(error)
              ? {
                  data: {
                    reason: JsonRpcInternalErrorReason.HostResourcesExhausted,
                  } satisfies InternalErrorData,
                }
              : {}),
          });
        }
      } finally {
        this.pendingRequestCount--;
      }
    });

    return succeeded;
  }

  private async notifyAcceptedMessageFailure(
    error: unknown,
    turnId: string
  ): Promise<void> {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) {
      return;
    }
    try {
      await emitAgentTurnCompletedNotification({
        sessionId,
        reason: classifyAgentTurnCompletionReason(error),
        turnId,
      });
    } catch (notificationError) {
      logException(
        notificationError,
        '[Daemon] JSON-RPC failed to emit accepted-message terminal notification',
        { sessionId }
      );
    }
    try {
      agentEventBus.emit(AgentEvent.AgentError, { error, sessionId });
    } catch (eventError) {
      logException(
        eventError,
        '[Daemon] JSON-RPC failed to emit accepted-message agent error',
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
    autonomyLevel?: AutonomyLevel;
    specModeModelId?: string | null;
    /**
     * Additional tool opt-ins from session state. Each ID feeds the
     * corresponding tool's `isToolEnabled({ enabledToolIds })` gate and never
     * acts as a restrictive allowlist.
     */
    additiveToolIds?: string[];
    /** Restrictive: tools to subtract from the default set. */
    disabledToolIds?: string[];
    /** Restrictive allowlist: agent may only use these tools (pure intersection). */
    restrictToolIds?: string[];
    skipPermissionsUnsafe?: boolean;
    depth?: number;
  }) {
    const resolvedSettings = resolveInteractionSettingsWithLegacyFallback({
      autonomyMode: params.autonomyMode,
      interactionMode: params.interactionMode,
      autonomyLevel: params.autonomyLevel,
    });
    const autoLevel =
      resolvedSettings.autonomyLevel &&
      resolvedSettings.autonomyLevel !== AutonomyLevel.Off
        ? resolvedSettings.autonomyLevel
        : undefined;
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
        auto: autoLevel,
        skipPermissionsUnsafe: params.skipPermissionsUnsafe,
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
        taskAvailableAtAnyAutonomy: true,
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

    if (this.oneShotParams?.execToolPolicyOptions) {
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
    const restrictToolIds = sessionService.getRestrictToolIds();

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
      autonomyMode: settings.autonomyMode,
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
      specModeModelId: settings.specModeModelId,
      additiveToolIds: enabledToolIds,
      disabledToolIds,
      restrictToolIds,
      skipPermissionsUnsafe,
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

  private async handleInitializeSession(
    request: InitializeSessionRequest
  ): Promise<void> {
    const initializeStart = performance.now();
    let initializeOutcome = 'success';
    logInfo('[Daemon] JSON-RPC handling initialize_session', {
      droidRequestId: request.id,
      sessionId: request.params.sessionId,
      machineId: request.params.machineId,
      cwd: request.params.cwd,
    });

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
        blockOnMcpLoad,
        autoRejectPermissionRequests,
        disableBuiltinSkills,
        structuredOutputFormat,
        callingMetadata: explicitCallingMetadata,
        forwardMissionWorkerNotifications,
      } = request.params;

      this.protocolAdapter.setForwardMissionWorkerNotifications(
        forwardMissionWorkerNotifications === true
      );

      this.blockOnMcpLoad = blockOnMcpLoad;
      this.lastMcpStatusNoticeKey = undefined;
      this.noticedToolsUnavailableServers.clear();

      // Select relay callbacks for remote sessions and loopback for local ones.
      await getMcpService().setRemoteCallbackUri(mcpOAuthCallbackUri);

      const hasDecoupledAutonomyFields = hasDecoupledInteractionSettings({
        interactionMode,
        autonomyLevel,
      });

      const normalizedSessionId = requestSessionId || generateUUID();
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

      const createSessionStart = performance.now();
      const sessionId = await this.sessionController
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
          autoRejectPermissionRequests: autoRejectPermissionRequests ?? false,
          ...(disableBuiltinSkills !== undefined
            ? { disableBuiltinSkills }
            : {}),
          initialSettings: {
            ...(!hasDecoupledAutonomyFields &&
              autonomyMode !== undefined && { autonomyMode }),
            ...(interactionMode !== undefined && { interactionMode }),
            ...(autonomyLevel !== undefined && { autonomyLevel }),
            ...(modelId !== undefined && { modelId }),
            ...(reasoningEffort !== undefined && { reasoningEffort }),
            ...(specModeModelId !== undefined && { specModeModelId }),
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
            ...((systemPrompt ?? systemPromptOverride) !== undefined && {
              systemPrompt: systemPrompt ?? systemPromptOverride,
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
        });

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
        this.applyStructuredOutputFormat(structuredOutputFormat);
        this.applyProtocolToolSelection({ skipPermissionsUnsafe });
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

      // Register SDK-provided MCP servers (mirrors ACP adapter pattern)
      if (request.params.mcpServers && request.params.mcpServers.length > 0) {
        const mcpService = getMcpService();
        await mcpService.start();
        const clientConfigs = mergeJsonRpcMcpConfigs(
          request.params.mcpServers,
          {}
        );
        await mcpService.setMergedMcpConfigs(clientConfigs);
        await mcpService.stopWatching();
      }

      const availableModels = await availableModelsPromise;
      const settings = this.sessionController.getSettings();
      this.subscribeToAssociatedPermissionRequests(sessionId);

      const responseEmitStart = performance.now();
      let responseEmitOutcome = 'success';
      try {
        this.protocolAdapter.emitResponse(request.id, {
          sessionId,
          hostId: this.sessionController.getSessionHostId(),
          session: { messages: [], ...(title !== undefined && { title }) },
          settings: this.toProtocolSessionSettings(settings),
          availableModels,
          ...(request.params.mcpServers && {
            mcpServers: request.params.mcpServers,
          }),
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
      initializeOutcome = 'error';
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

  private async handleLoadSession(request: LoadSessionRequest): Promise<void> {
    const loadStart = performance.now();
    let loadOutcome = 'success';
    try {
      await this.loadSession(request);
    } catch (error) {
      loadOutcome = 'error';
      throw error;
    } finally {
      recordRuntimeLatency(Metric.CLI_JSONRPC_LOAD_SESSION_LATENCY, loadStart, {
        outcome: loadOutcome,
      });
    }
  }

  private async loadSession(request: LoadSessionRequest): Promise<void> {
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
      forwardMissionWorkerNotifications,
    } = request.params;

    this.protocolAdapter.setForwardMissionWorkerNotifications(
      forwardMissionWorkerNotifications === true
    );

    // load_session carries no blockOnMcpLoad override, and MCP notice dedup
    // state is per-session; clear both so a previously initialized session's
    // gate opt-in or suppressed notice cannot leak into the loaded session.
    this.blockOnMcpLoad = undefined;
    this.lastMcpStatusNoticeKey = undefined;
    this.noticedToolsUnavailableServers.clear();

    // Serialize with any in-flight init for this session.
    const pendingInit = this.initializingSessions.get(sessionId);
    if (pendingInit) {
      try {
        await pendingInit;
      } catch (error) {
        logWarn(
          '[Daemon] JSON-RPC initialize_session failed before load_session; continuing',
          { sessionId, cause: error }
        );
      }
    }

    // Update callback ownership (may change on reconnect from another surface).
    await getMcpService().setRemoteCallbackUri(mcpOAuthCallbackUri);

    // Load session via controller (sets up settings sync, changes directory, loads mission state)
    const loadedSession = await this.sessionController.loadSession({
      sessionId,
      loadAllMessages: request.params.loadAllMessages,
      sessionOriginHint: request.params.sessionOriginHint,
      autoRejectPermissionRequests: autoRejectPermissionRequests ?? false,
      ...(disableBuiltinSkills !== undefined ? { disableBuiltinSkills } : {}),
      sessionSource: request.params.sessionSource,
      sessionLocation: request.params.sessionLocation,
      // The runner authoritatively knows whether the current session has a
      // turn queued or in flight; a load for that session must never rewrite
      // live conversation state from disk (AC-597).
      hasActiveLiveTurn: () =>
        this.isAgentLoopInProgress ||
        this.isProcessing ||
        this.interruptAgent !== null ||
        this.messageQueue.length > 0,
    });

    // Custom models are read from settings when this call starts, and
    // loadSession is what prepares settings for the session's cwd.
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

    await this.ensureToolsReadyUnlessOwnerLost();
    this.applyStructuredOutputFormat(structuredOutputFormat);
    this.applyProtocolToolSelection();

    // Initialize file snapshot tracking for the loaded session so that
    // get_rewind_info / execute_rewind don't crash with
    // "FileSnapshotService not initialized" (FAC-20547).
    const snapshotService = getFileSnapshotService();
    await snapshotService.initialize();
    await snapshotService.startSession(sessionId);

    // Register SDK-provided MCP servers (mirrors ACP adapter pattern)
    if (request.params.mcpServers && request.params.mcpServers.length > 0) {
      const mcpService = getMcpService();
      await mcpService.start();
      const clientConfigs = mergeJsonRpcMcpConfigs(
        request.params.mcpServers,
        {}
      );
      await mcpService.setMergedMcpConfigs(clientConfigs);
      await mcpService.stopWatching();
    }

    const availableModels = await availableModelsPromise;
    // A mission orchestrator's restore record lives in the mission directory;
    // read it so the loaded settings report hasPendingStandardRestore correctly.
    await hasPendingStandardRestore({
      sessionId,
      sessionService: getSessionService(),
    });
    // Read settings/cwd after loadSession and protocol overrides are applied.
    const settings = this.sessionController.getSettings();
    const currentCwd = getAgentWorkingDirectory();
    this.subscribeToAssociatedPermissionRequests(sessionId);

    // Get pending permissions and ask-user requests for page refresh restoration
    const pendingPermissions = this.protocolAdapter.getPendingPermissions();
    const pendingAskUserRequests =
      this.protocolAdapter.getPendingAskUserRequests();
    const pendingPickOptionsRequests =
      this.protocolAdapter.getPendingPickOptionsRequests();

    // Get queued user messages for page refresh restoration
    const queuedMessages = this.messageQueue.flatMap((item) =>
      item.kind === 'message'
        ? [{ requestId: item.request.id, ...item.request.params }]
        : []
    );

    // Pending elicitation state is rehydrated as Pending and resumed below.
    // Cap the client-facing history to the most recent messages; the full
    // agent context is already loaded into the ConversationStateManager, and
    // shipping thousands of messages produces a relay frame too large to
    // deliver (surfaces as a spurious "computer disconnected"). The client
    // sends its render budget via messageLimit; omitted falls back to the
    // worker default.
    const messageWindow = getClientSessionMessageWindow(
      loadedSession.messages,
      request.params.messageLimit
    );

    // Persisted subagent tool-use summaries so the Task renderer can show real
    // counts after child sessions close or the parent session reloads.
    const subagentInvocations =
      getSubagentInvocationSummariesForParent(sessionId);

    const agentTurnOutcome = request.params.agentTurnOutcomeTurnId
      ? await getSessionService().readAgentTurnOutcome({
          sessionId,
          turnId: request.params.agentTurnOutcomeTurnId,
        })
      : undefined;
    const hasResumablePendingTools = this.hasResumablePendingTools();
    const reportedWorkingState = this.sessionController.getWorkingState();
    // An automation run whose Task children keep it running reports
    // ExecutingTool to the daemon in place of its own Idle, on load as in its
    // working-state notifications.
    const loadWorkingState =
      reportedWorkingState === DroidWorkingState.Idle &&
      (hasResumablePendingTools ||
        getSessionService().isDaemonIdleHeld(sessionId))
        ? DroidWorkingState.ExecutingTool
        : reportedWorkingState;

    // Build result object
    const result: LoadSessionResult = {
      session: {
        messages: messageWindow.messages,
        title: loadedSession.title,
      },
      ...(request.params.agentTurnOutcomeTurnId && {
        agentTurnOutcome: agentTurnOutcome ?? null,
      }),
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
      ...(queuedMessages.length > 0 && { queuedMessages }),
      pendingMessageRequestIds: [...this.admittedTurnRequests.values()],
      isAgentLoopInProgress:
        this.isAgentLoopInProgress || hasResumablePendingTools,
      workingState:
        loadWorkingState === DroidWorkingState.Authenticating
          ? DroidWorkingState.Thinking
          : loadWorkingState,
      activity:
        loadWorkingState === DroidWorkingState.Authenticating
          ? loadWorkingState
          : undefined,
      backgroundWork: countOwedBackgroundWork(sessionId),
      backgroundProcesses:
        backgroundProcessTracker.getSessionSnapshot(sessionId),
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
      ...(loadedSession.decompSessionType && {
        decompSessionType: loadedSession.decompSessionType,
      }),
      ...(loadedSession.missionSnapshot && {
        mission: loadedSession.missionSnapshot,
      }),
      ...(subagentInvocations.length > 0 && { subagentInvocations }),
    };

    this.protocolAdapter.emitResponse(request.id, result);

    logInfo('[Daemon] JSON-RPC session loaded', { sessionId });
    this.registerSessionTurnHost(sessionId);
    // Runs once the loaded session is current, so its children's activity is
    // published for it. This worker is the only recoverer of its background
    // children. Only a hosting daemon's registry proves a recorded child
    // exited: a top-level stream exec embeds a daemon that restarts empty.
    void getBackgroundTaskCompletionInjector().recoverParentBackgroundChildren(
      sessionId,
      getParentDeliveryEligibleTaskInvocationIds,
      { reconcileStale: getTuiDaemonAdapter().reachesHostingDaemon() }
    );
    void this.emitCurrentMcpStatus();
    this.replayToolsUnavailableNotices();

    if (hasResumablePendingTools && !this.isResumePendingToolsActive()) {
      // Push onto the same queue user messages use so replay goes through one
      // ordered state machine (avoids the prior fire-and-forget +
      // isAgentLoopInProgress race).
      this.messageQueue.push({ kind: 'resume_pending_tools' });
      if (!this.isProcessing) {
        void this.processRequestQueue();
      }
    }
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
    this.interruptAgent = null;
    if (!this.pendingInterrupt) {
      this.wasInterrupted = false;
    }
    // Resume can be the first agent turn of a fresh worker process, so it
    // takes the same pre-turn org-policy join as processUserMessage. A
    // resumed pending-tools turn is not a user message, so it has no message
    // id to attribute the join or the gate to. The resume runs under the
    // session current once the join ends (a load_session can land mid-join),
    // so the sample is keyed when the step ends, as in prepareUserTurn.
    await recordPreTurnStep(
      PreTurnStep.OrgPolicyJoin,
      () => getSessionService().joinOrgPolicyBeforeTurn(),
      (outcome) => ({
        sessionId: this.sessionController.getSessionId() ?? undefined,
        turnId: undefined,
        outcome,
      })
    );
    if (this.workerLifecycle.isShuttingDown) {
      return;
    }
    // The resumed turn runs as the turn its pending executions came from, so
    // the gate resolves the connector catalog under that same key and the
    // resumed loop's build joins it.
    const turnId = resolveResumedTurnId();
    await this.awaitMcpReadinessBeforeAgentTurnIfEnabled(turnId);
    if (!this.beginAgentLoop()) {
      return;
    }

    try {
      await resumeAgentWithSession(
        {
          permissionHandler: this.permissionHandler,
          systemPromptOverride: this.getSystemPromptOverride(),
          getIdeClient: () => getAgentIdeClient() ?? undefined,
          getIdeState: () => getAgentIdeState() ?? this.ideState,
          turnId,
        },
        {
          onInterruptReady: (interruptFn) => {
            this.interruptAgent = interruptFn;

            // Apply pre-start interrupt latch.
            if (this.workerLifecycle.isShuttingDown || this.pendingInterrupt) {
              this.pendingInterrupt = false;
              void interruptFn().catch((error) => {
                logException(
                  error,
                  '[Daemon] JSON-RPC pending interrupt handler failed during resume'
                );
              });
            }
          },
          drainAllQueuedUserMessages: () => this.drainQueuedMessages(),
          drainEndOfLoopQueuedUserMessage: () =>
            this.drainEndOfLoopQueuedMessage(),
          getTurnCompletionReason: (defaultReason) =>
            this.getTurnCompletionReason(defaultReason),
          handOffSpecToClient: (payload) => this.handOffSpecToClient(payload),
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

  private async executeUserPromptSubmitHooks(params: {
    prompt: string;
    hasImages: boolean;
    messageId: string;
  }): Promise<{ prompt: string; hookContext?: string; blocked: boolean }> {
    const sessionService = getSessionService();
    const sessionId = this.sessionController.getSessionId() ?? 'unknown';
    const transcriptPath = sessionService.getSessionTranscriptPath() || '';
    const hookResults = await executeHooksWithDisplay(
      HookEventName.UserPromptSubmit,
      {
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: getAgentWorkingDirectory(),
        permission_mode: getPermissionModeString(
          sessionService.getCurrentAutonomyMode()
        ),
        hook_event_name: HookEventName.UserPromptSubmit,
        message_id: params.messageId,
        prompt: params.prompt,
        has_images: params.hasImages,
      },
      undefined,
      { sessionId }
    );

    let prompt = params.prompt;
    const hookContexts: string[] = [];
    const getHookContext = () =>
      hookContexts.length > 0 ? hookContexts.join('\n\n') : undefined;

    for (const result of hookResults) {
      if (isUserPromptSubmitBlock(result)) {
        // The reason becomes the ERROR notification's message, which the
        // daemon records as the failure detail of a hook-rejected automation
        // run, so a hook that explains itself is quoted verbatim whatever its
        // exit code; only the fallback text depends on it.
        const reason =
          (result.decision === 'block' ? result.reason : undefined) ||
          result.stderr ||
          result.stopReason ||
          result.systemMessage ||
          (result.exitCode === 3
            ? 'User prompt submission aborted by hook'
            : 'User prompt submission blocked by hook');
        // Idle follows in the caller, once the rejection is a durable turn
        // outcome.
        this.sessionController.setWorkingState(
          DroidWorkingState.StreamingAssistantMessage
        );
        agentEventBus.emit(AgentEvent.AgentError, {
          error: new Error(reason),
          sessionId,
        });
        return { prompt, hookContext: getHookContext(), blocked: true };
      }

      const updatedPrompt = result.hookSpecificOutput?.updatedInput?.prompt;
      if (typeof updatedPrompt === 'string') {
        prompt = updatedPrompt;
      }

      const additionalContext = getHookAdditionalContext(result);
      if (additionalContext) {
        hookContexts.push(additionalContext);
      }
    }

    return { prompt, hookContext: getHookContext(), blocked: false };
  }

  private async processUserMessage(
    request: AcceptedAddUserMessageRequest,
    factoryTraceParentContext?: Context
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC processing user message');
    this.ensureSessionInitialized();

    const resolved = await this.resolveDeferredUserMessageParams(
      request.params,
      request.id
    );
    try {
      if (this.workerLifecycle.isShuttingDown) {
        return;
      }
      if (!resolved) {
        const sessionId = this.sessionController.getSessionId();
        if (sessionId) {
          await emitAgentTurnCompletedNotification({
            sessionId,
            reason: AgentTurnCompletionReason.Error,
            turnId: request.params.messageId,
          });
        }
        return;
      }
      await this.runResolvedUserMessage(
        request,
        resolved,
        factoryTraceParentContext
      );
    } finally {
      this.discardPendingNotices();
    }
  }

  /**
   * The pre-turn window: the org-policy join, a mission agent taking up its
   * mission's model settings, the prompt-submit hooks, and attachment
   * preparation, each recorded when it ends. load_session is
   * dispatched outside the user-message queue, so the current session can
   * move while these await: each record names the session current when its
   * step ended, and the files and the turn name the session read after image
   * preparation and before file processing. A load landing during
   * processFileAttachments therefore leaves the attachments record naming
   * the newer session while the files and the turn keep the one read.
   * Returns undefined when the turn must not start; the steps that ran by
   * then are already recorded.
   */
  private async prepareUserTurn(
    activeRequest: AcceptedAddUserMessageRequest
  ): Promise<PreparedUserTurn | undefined> {
    const { messageId, text, content, images, imagePaths, files } =
      activeRequest.params;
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
    await recordPreTurnStep(
      PreTurnStep.OrgPolicyJoin,
      () => getSessionService().joinOrgPolicyBeforeTurn(),
      (outcome) => ({ ...keysNow(), outcome })
    );
    if (this.workerLifecycle.isShuttingDown) {
      return undefined;
    }
    if (this.missionAgentPickRecord) await this.missionAgentPickRecord;
    // After the join: a model switch is checked against the org's policy.
    const missionIdentity = getMissionV2SessionTagMetadata(
      getSessionService().getCurrentSessionTags()
    );
    if (missionIdentity?.kind === MissionV2SessionKind.Agent) {
      await recordPreTurnStep(
        PreTurnStep.MissionAgentSettings,
        () => this.adoptMissionAgentModelSettings(missionIdentity),
        (outcome) => ({ ...keysNow(), outcome })
      );
      if (this.workerLifecycle.isShuttingDown) {
        return undefined;
      }
    }
    const promptHookResult = await recordPreTurnStep(
      PreTurnStep.PromptSubmitHooks,
      () =>
        this.executeUserPromptSubmitHooks({
          prompt: text,
          hasImages:
            (content?.some(
              (block) => block.type === MessageContentBlockType.Image
            ) ??
              false) ||
            (images?.length ?? 0) > 0 ||
            (imagePaths?.length ?? 0) > 0,
          messageId,
        }),
      keysNow
    );
    if (promptHookResult.blocked) {
      if (!this.workerLifecycle.isShuttingDown) {
        agentEventBus.emit(AgentEvent.ProjectNotification, {
          notification: {
            type: SessionNotificationType.QUEUED_MESSAGES_DISCARDED,
            text,
            requestId: activeRequest.id,
          },
        });
        // A load_session can clear the current id across its own awaits, so a
        // veto landing then has no session to complete a turn for.
        const sessionId = this.sessionController.getSessionId();
        if (sessionId) {
          await emitAgentTurnCompletedNotification({
            sessionId,
            reason: AgentTurnCompletionReason.PromptRejected,
            turnId: messageId,
          });
        }
      }
      // Same ordering as a turn's finally in sharedAgentRunner: Idle only
      // after the durable completion, so no reader pairs an idle child with
      // a rejection it has not seen yet.
      this.sessionController.setWorkingState(DroidWorkingState.Idle);
      return undefined;
    }
    if (this.workerLifecycle.isShuttingDown) {
      return undefined;
    }
    return await recordPreTurnStep(
      PreTurnStep.Attachments,
      async () => {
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
          prompt: promptHookResult.prompt,
          hookContext: promptHookResult.hookContext,
          compressedImages,
          processedFiles: await this.sessionController.processFileAttachments(
            sessionId,
            files
          ),
        };
      },
      keysNow
    );
  }

  private async runResolvedUserMessage(
    request: AcceptedAddUserMessageRequest,
    resolved: ResolvedUserMessage,
    factoryTraceParentContext?: Context
  ): Promise<void> {
    const activeRequest = { ...request, params: resolved.params };
    const {
      messageId,
      text,
      content,
      outputFormat,
      skipAgentLoop,
      role,
      visibility,
      userMessageSource,
      sender,
      author,
      chatSettingsCatalog,
    } = activeRequest.params;

    chatSettingsCatalogService.replace(chatSettingsCatalog);

    // When skipAgentLoop is set, persist the message without running the agent.
    // Used by bash mode and daemon-owned notices that should not start a turn.
    if (skipAgentLoop) {
      const sessionService = getSessionService();
      const messageContent = content ?? [
        { type: MessageContentBlockType.Text, text } as const,
      ];
      const messageRole = role ?? MessageRole.User;
      const messageVisibility = visibility ?? MessageVisibility.Both;
      const message: FactoryDroidMessage = {
        id: activeRequest.params.messageId,
        role: messageRole,
        content: messageContent,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        visibility: messageVisibility,
        ...(userMessageSource ? { userMessageSource } : {}),
        ...(sender ? { sender } : {}),
        ...(author ? { author } : {}),
      };
      await sessionService.appendMessage(message, {
        requestId: activeRequest.id,
      });
      // Also add to the in-memory ConversationStateManager so the agent
      // loop sees this message in conversation history on the next turn.
      getConversationStateManager().updateAction({
        type: 'ADD_USER_MESSAGE',
        content: messageContent,
        id: message.id,
        role: messageRole,
        visibility: messageVisibility,
        ...(sender ? { sender } : {}),
        ...(author ? { author } : {}),
      });
      resolved.publishSystemMessages?.();
      // The client only knew it sent a prompt, so it optimistically started
      // streaming; a state-only command must report idle or it stays stuck.
      if (!request.params.skipAgentLoop) {
        this.sessionController.setWorkingState(
          DroidWorkingState.StreamingAssistantMessage
        );
        this.sessionController.setWorkingState(DroidWorkingState.Idle);
      }
      // Note: the enqueueRequest() caller already sent a success response for
      // this request.id, so we only return here without emitting another one.
      return;
    }

    if (this.workerLifecycle.isShuttingDown) {
      return;
    }
    const prepared = await this.prepareUserTurn(activeRequest);
    if (!prepared || this.workerLifecycle.isShuttingDown) {
      return;
    }
    const {
      sessionId,
      prompt: finalPrompt,
      hookContext,
      compressedImages,
      processedFiles,
    } = prepared;

    // Reset interrupt state for new execution, but preserve a pre-start latch
    // set by interrupt_session while this queued request was being prepared.
    this.interruptAgent = null;
    if (!this.pendingInterrupt) {
      this.wasInterrupted = false;
    }
    await this.awaitMcpReadinessBeforeAgentTurnIfEnabled(
      messageId,
      lateToolCatalogTurnId(messageId, request.lateToolCatalogWake)
    );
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
        while (!this.pendingInterrupt && !this.workerLifecycle.isShuttingDown) {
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
    // worker still runs it so the pending interrupt reports it cancelled to its
    // parent. An in-process worker's owner has already recorded its exit, so
    // starting the turn would overwrite that outcome.
    if (
      this.workerLifecycle.isShuttingDown &&
      this.processHost.kind === AgentProcessHostKind.InProcess
    ) {
      this.finishAgentLoop();
      return;
    }

    const systemPromptOverride = this.getSystemPromptOverride();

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
          systemPromptOverride,
          messageId,
          requestId: activeRequest.id,
          role,
          visibility,
          outputFormat,
          hookContext,
          userMessageSource,
          sender,
          author,
          lateToolCatalogWake: request.lateToolCatalogWake,
          factoryTraceParentContext,
          getIdeClient,
          getIdeState: () => getAgentIdeState() ?? this.ideState,
        },
        {
          onInterruptReady: (interruptFn) => {
            this.interruptAgent = interruptFn;

            // If an interrupt was requested before the handler was ready, execute it now
            if (this.workerLifecycle.isShuttingDown || this.pendingInterrupt) {
              this.pendingInterrupt = false;
              void interruptFn().catch((error) => {
                logException(
                  error,
                  '[Daemon] JSON-RPC pending interrupt handler failed'
                );
              });
            }
          },
          drainAllQueuedUserMessages: () => this.drainQueuedMessages(),
          drainEndOfLoopQueuedUserMessage: () =>
            this.drainEndOfLoopQueuedMessage(),
          getTurnCompletionReason: (defaultReason) =>
            this.getTurnCompletionReason(defaultReason),
          handOffSpecToClient: (payload) => this.handOffSpecToClient(payload),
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

    // Delegated sessions exit after a completed turn unless interrupted for follow-up.
    if (this.shouldExitAfterDelegatedTurn() && !this.wasInterrupted) {
      await this.finishDelegatedTurn(turnError);
    }
  }

  /**
   * Terminal step of a delegated-session turn. Mission workers that finished
   * without submitting a handoff first get a bounded in-process nudge turn;
   * if the handoff is still missing afterwards, a structured WorkerFailed
   * entry is written so the orchestrator can tell "model never handed off"
   * apart from a real process crash (AC-902). Then the process self-exits.
   */
  private async finishDelegatedTurn(turnError?: unknown): Promise<void> {
    if (await this.deferDelegatedExitForMissingHandoff(turnError)) {
      return;
    }

    logInfo(
      '[Daemon] JSON-RPC delegated session exiting after completing turn'
    );
    // The turn-completed notification may still sit in the stdout queue; the
    // process host's exit drains it before process.exit() (AC-597).
    await this.stop();
    await this.processHost.exit(0);
  }

  /**
   * Mission-worker handoff guard for the delegated self-exit path.
   *
   * Returns true when a nudge turn was queued and the process must stay
   * alive. Returns false when the session should proceed to exit; in the
   * no-handoff terminal case this also records a WorkerFailed entry with
   * `failureReason: ExitedWithoutHandoff` (best-effort) so the MissionRunner
   * classifies the exit as an incomplete handoff instead of a crash.
   */
  private async deferDelegatedExitForMissingHandoff(
    turnError?: unknown
  ): Promise<boolean> {
    const tags = getSessionService().getCurrentSessionTags() ?? [];
    if (!isMissionWorkerSession(tags)) {
      return false;
    }

    const sessionId = this.sessionController.getSessionId();
    const missionSessionId = getSessionService().getDecompMissionId();
    if (!sessionId || !missionSessionId) {
      return false;
    }

    const missionFileService = getMissionFileService(missionSessionId);
    let hasHandoff: boolean;
    try {
      const progressLog = await missionFileService.readProgressLog();
      hasHandoff = progressLog.some(
        (entry) =>
          entry.type === ProgressLogEntryType.WorkerCompleted &&
          entry.workerSessionId === sessionId
      );
    } catch (error) {
      // Never block the exit path on a progress-log read failure; the
      // orchestrator-side classification will fall back to the crash branch.
      logWarn(
        '[Daemon] JSON-RPC failed to read mission progress log before delegated exit',
        { sessionId, cause: error }
      );
      return false;
    }

    if (hasHandoff) {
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
      this.messageQueue.push({ kind: 'mission_handoff_nudge' });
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
        { sessionId }
      );
    } catch (error) {
      logWarn(
        '[Daemon] JSON-RPC failed to record WorkerFailed before delegated exit',
        {
          sessionId,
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
   */
  private async processMissionHandoffNudge(): Promise<void> {
    const sessionId = this.sessionController.getSessionId() ?? undefined;
    const turnId = generateUUID();

    this.interruptAgent = null;
    if (!this.pendingInterrupt) {
      this.wasInterrupted = false;
    }
    await this.awaitMcpReadinessBeforeAgentTurnIfEnabled(turnId);
    this.beginAgentLoop();
    // Mirrors processRequestQueue: the shutdown path needs a turn id to
    // attribute a forced terminal notification to.
    this.activeTurnId = turnId;

    let turnError: unknown;
    try {
      const result = await runAgentWithSession(
        {
          prompt: MISSION_HANDOFF_NUDGE_PROMPT,
          permissionHandler: this.permissionHandler,
          systemPromptOverride: this.getSystemPromptOverride(),
          messageId: turnId,
          getIdeClient: () => getAgentIdeClient() ?? undefined,
          getIdeState: () => getAgentIdeState() ?? this.ideState,
        },
        {
          onInterruptReady: (interruptFn) => {
            this.interruptAgent = interruptFn;

            if (this.pendingInterrupt) {
              this.pendingInterrupt = false;
              void interruptFn().catch((error) => {
                logException(
                  error,
                  '[Daemon] JSON-RPC pending interrupt handler failed during handoff nudge'
                );
              });
            }
          },
          drainAllQueuedUserMessages: () => this.drainQueuedMessages(),
          drainEndOfLoopQueuedUserMessage: () =>
            this.drainEndOfLoopQueuedMessage(),
          getTurnCompletionReason: (defaultReason) =>
            this.getTurnCompletionReason(defaultReason),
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
        sessionId,
      });
    } finally {
      this.finishAgentLoop();
      this.activeTurnId = undefined;
    }

    if (this.shouldExitAfterDelegatedTurn() && !this.wasInterrupted) {
      await this.finishDelegatedTurn(turnError);
    }
  }

  private shouldExitAfterDelegatedTurn(): boolean {
    const tags = getSessionService().getCurrentSessionTags() ?? [];
    return isDelegatedTurnExitSession(tags);
  }

  /**
   * The primary pause-on-interrupt lives in AgentLoop.stopAgent so every exec
   * mode pauses the mission when a turn is stopped. The runner-side calls
   * remain for two reasons: they guarantee the mission is already paused when
   * each interrupt RPC response resolves (stopAgent can settle after a
   * duplicate interrupt's join), and they cover paths where stopAgent never
   * runs (no active execution, or a pendingInterrupt latch for a turn that
   * settles without the interrupt handler becoming ready). pauseMissionRunner
   * is idempotent: it dedupes in-flight pauses and only transitions active
   * mission states.
   */
  private async pauseMissionAfterInterrupt(
    isDelegatedSession: boolean
  ): Promise<void> {
    if (isDelegatedSession) {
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
    sessionId: string | null | undefined
  ): Promise<void> {
    const scriptRuns = getScriptRunsIfStarted();
    if (!sessionId || !scriptRuns) return;
    try {
      await scriptRuns.interruptSession(sessionId);
      await scriptRuns.publishInterruptNotice(sessionId, (text) =>
        persistSystem(
          (action) => getConversationStateManager().updateAction(action),
          text,
          MessageVisibility.LLMOnly
        )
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
    const sessionId = this.sessionController.getSessionId();

    logInfo('[Daemon] JSON-RPC handling interrupt_session', {
      sessionId: sessionId ?? undefined,
      isActive: this.isAgentLoopInProgress,
      isLoading: this.isProcessing,
      count: this.messageQueue.length,
      // eslint-disable-next-line factory/no-nested-log-metadata -- interrupt-handler state flags consumed as a unit
      value: {
        hasInterruptHandler: !!this.interruptAgent,
        pendingInterrupt: this.pendingInterrupt,
      },
    });

    // Cancel pending interactive requests immediately
    this.protocolAdapter.rejectAllPendingPermissions();
    this.protocolAdapter.rejectAllPendingAskUserRequests();
    this.protocolAdapter.rejectAllPendingPickOptionsRequests();

    const tags = getSessionService().getCurrentSessionTags() ?? [];
    const isDelegatedSession = isDelegatedTurnExitSession(tags);

    // A stop withdraws the tool-catalog wake the last turn left armed before
    // the paths below diverge: a persist-only message or a queue drain counts
    // as active execution, yet no running loop consumes the arm.
    if (sessionId) takeLateToolCatalogWake(sessionId);

    const hasActiveExecution =
      this.isAgentLoopInProgress ||
      this.interruptAgent !== null ||
      this.isProcessing ||
      this.messageQueue.length > 0;

    if (!hasActiveExecution) {
      await this.interruptIdleSessionScripts(sessionId);
      await this.pauseMissionAfterInterrupt(isDelegatedSession);
      this.sessionController.setWorkingState(DroidWorkingState.Idle);
      // No active execution - return success anyway (idempotent)
      this.protocolAdapter.emitResponse(request.id, {});
      logInfo('[Daemon] JSON-RPC no active execution to interrupt');

      // Delegated sessions stay alive after interrupt for follow-up messages.
      if (isDelegatedSession) {
        this.wasInterrupted = true;
      }
      return;
    }

    if (this.activeInterruptPromise) {
      try {
        await this.activeInterruptPromise;
      } catch (error) {
        logWarn(
          '[Daemon] JSON-RPC duplicate interrupt_session joined failed interrupt',
          {
            cause: error,
          }
        );
      }
      await this.pauseMissionAfterInterrupt(isDelegatedSession);
      this.protocolAdapter.emitResponse(request.id, {});
      logInfo(
        '[Daemon] JSON-RPC duplicate interrupt_session joined active interrupt'
      );
      return;
    }

    // Mark active turns as interrupted so their completion reason is Cancelled.
    // Delegated sessions also use this flag to skip post-turn exit.
    this.wasInterrupted = true;

    try {
      const interruptPromise = (async () => {
        if (this.interruptAgent) {
          const stopAgent = this.interruptAgent();
          this.interruptAgent = null;
          this.pendingInterrupt = false;
          if (isDelegatedSession) {
            await stopAgent;
          } else {
            void stopAgent.catch((error) => {
              logWarn(
                '[Daemon] JSON-RPC interactive interrupt cleanup failed',
                {
                  cause: error,
                }
              );
            });
          }
        } else {
          // Handler not ready yet: only latch interrupts for a turn that is
          // actively preparing/running, not for queue-only drains.
          this.pendingInterrupt =
            this.isProcessing || this.isAgentLoopInProgress;
        }

        // Drain queued user messages and emit notification so the client
        // can restore the text into the chat input.
        this.drainQueueAndNotify();

        // Interactive clients need an immediate acknowledgement so Escape
        // never waits on durable tool cleanup. The turn continues cancelling
        // in the background and publishes its final structured tool result.
        // Delegated workers retain the stronger completion barrier because
        // their caller uses this response as a child-lifecycle boundary.
        if (isDelegatedSession) {
          await this.activeTurnSettledPromise;
        }
      })();
      this.activeInterruptPromise = interruptPromise;
      await interruptPromise;

      // Await the pause before responding so the mission is already Paused
      // when the client's interrupt RPC resolves.
      await this.pauseMissionAfterInterrupt(isDelegatedSession);

      this.protocolAdapter.emitResponse(request.id, {});
      logInfo('[Daemon] JSON-RPC session interrupted successfully');
    } catch (error) {
      this.interruptAgent = null;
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
      this.activeInterruptPromise = null;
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
    catalogTurnId: string | undefined = turnId
  ): Promise<void> {
    this.refreshMcpListeners();
    if (!this.isBlockOnMcpLoadEnabled()) {
      return;
    }
    await this.awaitMcpReadinessBeforeAgentTurn(turnId, catalogTurnId);
  }

  /** The gate yields to an interrupt or shutdown as one, whichever leg holds. */
  private isReadinessGateReleased(): boolean {
    return this.pendingInterrupt || this.workerLifecycle.isShuttingDown;
  }

  /**
   * One gate, one deadline, one sample: the turn waits for MCP readiness and
   * for its own connector catalog resolution, both run against the same
   * deadline, so an opted-in session's first request carries the full tool
   * catalog. An interrupt or shutdown releases the whole gate. The recorded
   * hold reason is the leg that released last among those that held the
   * turn: the connector leg counts only when it was still pending once the
   * MCP leg released, and the MCP leg runs again when a connector hold
   * outlasted its last read. The deadline is on the monotonic clock
   * (`performance.now()`), like the connector memo's bound and the MCP
   * service's settle deadlines, so a wall-clock correction can neither
   * stretch nor cut the hold.
   */
  private async awaitMcpReadinessBeforeAgentTurn(
    turnId: string | undefined,
    catalogTurnId: string | undefined
  ): Promise<void> {
    const timeoutMs = getMcpBlockingLoadTimeoutMs();
    const gateStartedAt = performance.now();
    const deadline = gateStartedAt + timeoutMs;
    const sessionId = this.sessionController.getSessionId() ?? undefined;

    // Resolved under the turn's own key and bounded by this deadline, so the
    // turn's catalog build joins a memo that records the listing the gate
    // waited for instead of starting another resolution (which would blank
    // those tools) or waiting its cold-turn bound again after the gate.
    // Never rejects, and short-circuits when airgapped. Only a memo still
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
    });
    let { outcome, lastHold } = mcpLeg;
    const connectorTimedOut = async (): Promise<void> => {
      outcome = 'timed_out';
      lastHold = McpReadinessHoldReason.ConnectorCatalog;
      logWarn(
        '[Daemon] JSON-RPC proceeding without the full connector catalog after the readiness timeout',
        { timeout: timeoutMs }
      );
      if (mcpLeg.outcome === 'start_failed' || this.isReadinessGateReleased()) {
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
    if (
      connectorHeld &&
      !this.isReadinessGateReleased() &&
      outcome !== 'timed_out'
    ) {
      const connectorHeldAfterMcp = connectorPending;
      if (connectorPending) {
        lastHold = McpReadinessHoldReason.ConnectorCatalog;
      }
      while (
        connectorPending &&
        !this.isReadinessGateReleased() &&
        performance.now() < deadline
      ) {
        await readinessPoll(
          connectorLeg,
          Math.min(MCP_READINESS_POLL_INTERVAL_MS, deadline - performance.now())
        );
      }
      if (connectorPending) {
        // Still pending at the deadline: the memo's bound is this deadline,
        // so its own timeout lands in the same tick. An interrupt that ended
        // the wait instead is recorded below, with every other interrupted
        // connector wait.
        if (!this.isReadinessGateReleased()) {
          await connectorTimedOut();
        }
      } else if (
        connectorResolution?.wait === ConnectorCatalogWaitOutcome.TimedOut
      ) {
        await connectorTimedOut();
      } else if (
        connectorHeldAfterMcp &&
        !this.isReadinessGateReleased() &&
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
    if (connectorPending && this.isReadinessGateReleased()) {
      if (outcome !== 'interrupted') {
        outcome = 'interrupted';
        lastHold = McpReadinessHoldReason.ConnectorCatalog;
      }
      abandonConnectorLeg();
    }

    // The gate's status record is the read the MCP leg's latest run ended
    // on, published once however many times that leg ran.
    if (mcpLeg.notification !== undefined) {
      const { notification } = mcpLeg;
      if (notification.summary.total > 0 || notification.summary.configError) {
        agentEventBus.emit(AgentEvent.McpStatusChanged, { notification });
      }
      this.persistMcpStatusNoticeIfNeeded(notification, {
        timedOut: mcpLeg.timedOut,
        timeoutMs,
      });
    }

    const durationMs = performance.now() - gateStartedAt;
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
  }

  private async awaitMcpReadiness({
    timeoutMs,
    deadline,
    sessionId,
    turnId,
  }: {
    timeoutMs: number;
    deadline: number;
    sessionId: string | undefined;
    turnId: string | undefined;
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
          this.isReadinessGateReleased() ||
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
      currentHold !== undefined && this.isReadinessGateReleased();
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

  private persistMcpStatusNoticeIfNeeded(
    notification: Awaited<ReturnType<typeof buildMcpStatusNotification>>,
    options: { timedOut: boolean; timeoutMs: number }
  ): void {
    const noticeKey = buildMcpStatusNoticeKey(notification, options.timedOut);
    if (noticeKey === undefined) {
      // A later failure is a new episode, even if its text matches the old one.
      this.lastMcpStatusNoticeKey = undefined;
      return;
    }
    if (
      noticeKey === this.lastMcpStatusNoticeKey &&
      !shouldReannounceMcpStatusNotice({
        notification,
        timedOut: options.timedOut,
        history: getConversationStateManager().getAllMessages(),
      })
    ) {
      return;
    }

    const notice = buildMcpStatusSystemNotice(notification, options);
    const llmContext = buildMcpStatusLlmContext(notification, options);
    if (!notice && !llmContext) {
      return;
    }

    this.lastMcpStatusNoticeKey = noticeKey;
    if (notice) {
      persistSystem(
        (action) => getConversationStateManager().updateAction(action),
        notice,
        MessageVisibility.UserOnly
      );
    }

    if (llmContext) {
      getConversationStateManager().updateAction({
        type: 'ADD_CONTEXT_MESSAGE',
        content: [
          { type: MessageContentBlockType.Text, text: llmContext } as const,
        ],
      });
    }
  }

  private beginAgentLoop(): boolean {
    if (this.workerLifecycle.isShuttingDown) {
      return false;
    }
    this.isAgentLoopInProgress = true;
    this.activeTurnSettledPromise = new Promise<void>((resolve) => {
      this.activeTurnSettledResolve = resolve;
    });
    return true;
  }

  private finishAgentLoop(): void {
    this.discardPendingNotices();
    this.isAgentLoopInProgress = false;
    this.interruptAgent = null;
    this.pendingInterrupt = false;

    const resolve = this.activeTurnSettledResolve;
    this.activeTurnSettledPromise = null;
    this.activeTurnSettledResolve = null;
    resolve?.();
  }

  private async handleCloseSession(
    request: CloseSessionRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling close_session', {
      sessionId: this.sessionController.getSessionId() ?? undefined,
      reason: request.params.reason,
    });
    const sessionId = this.sessionController.getSessionId();
    if (sessionId) {
      clearPromptCachePromotion(sessionId);
    }
    this.unregisterSessionTurnHost();
    this.protocolAdapter.rejectAllPendingPermissions();
    this.protocolAdapter.rejectAllPendingAskUserRequests();
    this.protocolAdapter.rejectAllPendingPickOptionsRequests();

    const interruptAgent = this.interruptAgent;
    if (interruptAgent) {
      this.interruptAgent = null;
      this.pendingInterrupt = false;
      this.wasInterrupted = true;
      void interruptAgent().catch((error) => {
        logWarn(
          '[Daemon] JSON-RPC failed to interrupt active turn while closing',
          {
            cause: error,
          }
        );
      });
    } else if (
      !this.activeInterruptPromise &&
      (this.isProcessing || this.isAgentLoopInProgress)
    ) {
      this.pendingInterrupt = true;
      this.wasInterrupted = true;
    }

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
      await getSessionService().releaseBackgroundChildStatus();
      await getSessionService().executeSessionEndHooks({
        reason: request.params.reason ?? 'other',
        owner: 'agent',
      });
      this.protocolAdapter.emitResponse(request.id, {});
      void Promise.resolve().then(() => this.stop());
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC error closing session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A client that opted in starts the handoff session itself: create it without
   * switching to it and tell the client its ID and opening prompt. A creation
   * failure rejects so the turn fails, instead of running in place, because the
   * client is not following an in-place session switch. Once the user stops the
   * turn, the client hears nothing, so it never starts the implementation; this
   * still resolves true so the caller does not run the handoff in place.
   */
  private async handOffSpecToClient(
    payload: ApprovedSpecNewSessionPayload
  ): Promise<boolean> {
    const clientSpecHandoff = this.protocolAdapter.consumeClientSpecHandoff();
    if (!clientSpecHandoff) {
      return false;
    }
    const sessionId = getSessionService().getCurrentSessionId();
    if (!sessionId) {
      return false;
    }
    if (this.wasInterrupted) {
      return true;
    }
    const { newSessionId, handoff } =
      await createDetachedSpecHandoffSession(payload);
    if (this.wasInterrupted) {
      logInfo(
        '[Daemon] JSON-RPC spec handoff session not announced after interrupt',
        {
          sessionId,
          newSessionId,
        }
      );
      return true;
    }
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

  private getTurnCompletionReason(
    defaultReason: AgentTurnCompletionReason
  ): AgentTurnCompletionReason {
    const reason = this.resolveTurnCompletionReason(defaultReason);
    this.lastTurnCompletionReason = reason;
    if (this.oneShotParams && !isSuccessfulTurnCompletionReason(reason)) {
      this.turnFailureSinceLastCheck ??= reason;
    }
    return reason;
  }

  private resolveTurnCompletionReason(
    defaultReason: AgentTurnCompletionReason
  ): AgentTurnCompletionReason {
    // Checked before `wasInterrupted`: failing without an approver interrupts
    // the loop to unwind it, so the interrupt latch is set too and would
    // otherwise mask the more specific reason.
    if (this.didFailForMissingApprover) {
      return AgentTurnCompletionReason.NoApproverAvailable;
    }
    if (this.wasInterrupted) {
      return AgentTurnCompletionReason.Cancelled;
    }
    if (this.didReceiveProcessExitSignal) {
      return AgentTurnCompletionReason.ProcessExit;
    }
    return defaultReason;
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
    if (!this.didFailForMissingApprover) {
      this.didFailForMissingApprover = true;
      const settings = this.sessionController.getSettings();
      logWarn(
        '[Daemon] JSON-RPC one-shot run cannot answer a client request; failing the turn',
        {
          sessionId: this.sessionController.getSessionId() ?? undefined,
          source,
          // The autonomy level is what decided the request had to be asked at
          // all, so it is the first thing to check when a run fails here.
          autonomyLevel: settings.autonomyLevel,
          interactionMode: settings.interactionMode,
        }
      );
    }
    void this.interruptAgent?.().catch((error) => {
      logException(
        error,
        '[Daemon] JSON-RPC failed to interrupt turn after missing approver'
      );
    });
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

    // Need an active execution to interrupt
    if (!this.interruptAgent) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: 'No active execution to interrupt',
      });
      return;
    }

    try {
      // Create interrupt callback that will cancel the current execution
      const interruptCallback = async () => {
        if (this.interruptAgent) {
          await this.interruptAgent();
          this.interruptAgent = null;
          this.pendingInterrupt = false;
        }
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
   * Mission Control's interrupt: stops a worker's running turn, as the TUI's
   * session viewer does. The worker session stays, so a message can follow.
   */
  private async handleInterruptWorkerSession(
    request: Extract<
      ClientRequest,
      { method: DroidServerMethod.INTERRUPT_WORKER_SESSION }
    >
  ): Promise<void> {
    const { workerSessionId } = request.params;
    logInfo('[Daemon] JSON-RPC handling interrupt_worker_session', {
      workerSessionId,
    });
    try {
      await getTuiDaemonAdapter().interruptSession(workerSessionId);
      this.protocolAdapter.emitResponse(request.id, {});
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC error interrupting worker session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Mission Control's chat: sends a worker a message from the person, as the
   * TUI's session viewer does.
   */
  /**
   * The person's Stop or Rename on one of this lead's workstream agents, done
   * as the mission roster does them (`stopDroid`, `renameDroid` as a mission
   * session): a rename is the person's, so the lead keeps that name. Refused
   * for a session that is not one of this lead's agents.
   */
  private async handleAgentSessionAction(
    request: Extract<
      ClientRequest,
      {
        method:
          | DroidServerMethod.STOP_AGENT_SESSION
          | DroidServerMethod.RENAME_AGENT_SESSION;
      }
    >
  ): Promise<void> {
    const { agentSessionId } = request.params;
    logInfo('[Daemon] JSON-RPC handling workstream agent action', {
      method: request.method,
      agentSessionId,
    });
    try {
      const lead = this.sessionController.getSessionId();
      const pointer = getMissionV2SessionTagPointer(
        getSessionService().readSavedSessionTagsById(agentSessionId)
      );
      if (
        !lead ||
        pointer?.kind !== MissionV2SessionKind.Agent ||
        pointer.missionId !== lead
      ) {
        throw new MetaError('That session is not one of this lead’s agents', {
          agentSessionId,
          reason: 'not_this_leads_agent',
        });
      }
      const target = { sessionId: agentSessionId, machineId: LOCAL_MACHINE_ID };
      switch (request.method) {
        case DroidServerMethod.STOP_AGENT_SESSION:
          await stopDroid(target);
          break;
        case DroidServerMethod.RENAME_AGENT_SESSION:
          await renameDroid(target, request.params.title, {
            missionSession: true,
          });
          break;
      }
      this.protocolAdapter.emitResponse(request.id, {});
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC error acting on a workstream agent');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleSendWorkerMessage(
    request: Extract<
      ClientRequest,
      { method: DroidServerMethod.SEND_WORKER_MESSAGE }
    >
  ): Promise<void> {
    const { workerSessionId, text } = request.params;
    logInfo('[Daemon] JSON-RPC handling send_worker_message', {
      workerSessionId,
    });
    try {
      await getTuiDaemonAdapter().addUserMessage({
        sessionId: workerSessionId,
        text,
      });
      this.protocolAdapter.emitResponse(request.id, {});
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC error messaging worker session');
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
    const tags = setMissionV2AgentModelSettings(
      getSessionService().getCurrentSessionTags(),
      mission
    );
    if (tags) this.sessionController.setTags(tags);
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
        rejectionMessage: 'Model not allowed by organization policy',
      });
      if (rejection) return rejection;
      if (!isCurrent()) return undefined;
      if (modelId !== currentModelId) {
        const result = await this.sessionController.switchModel(
          modelId,
          agentReasoningEffort
        );
        if (!result.success) return result.error || 'Failed to switch model';
        this.initModelWithCredentialNotice(
          resolveActiveModel(getSessionService())
        );
        return undefined;
      }
    }
    if (
      agentReasoningEffort !== undefined &&
      agentReasoningEffort !==
        this.sessionController.getSettings().reasoningEffort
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
      compactionTokenLimit,
      compactionThresholdCheckEnabled,
      toolExecutionMode,
      additionalToolIds,
      enabledToolIds,
      disabledToolIds,
      restrictToolIds,
    } = request.params;

    const sessionService = getSessionService();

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
    // performs provider-switch compaction (persisting a summary / locked
    // provider) before its own policy check, so a still-blocked model must
    // not reach it. Each id is resolved the same way the downstream setter
    // resolves it, so this check accepts and rejects exactly what the
    // setter's own validation would.
    for (const { requestedModelId, slotLabel, rejectionMessage } of [
      {
        requestedModelId: modelId,
        slotLabel: 'model',
        rejectionMessage: 'Model not allowed by organization policy',
      },
      {
        requestedModelId: specModeModelId,
        slotLabel: 'specModeModel',
        rejectionMessage: 'Spec mode model not allowed by organization policy',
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
    // Handle model switch with compaction via SessionController
    if (modelId !== undefined) {
      if (modelId !== previousModelSettings.modelId) {
        const result = await this.sessionController.switchModel(
          modelId,
          reasoningEffort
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

    // Apply other settings
    const hasDecoupledAutonomyFields = hasDecoupledInteractionSettings({
      interactionMode,
      autonomyLevel,
    });

    if (interactionMode !== undefined) {
      this.sessionController.setInteractionMode(interactionMode);
    }

    if (autonomyLevel !== undefined) {
      this.sessionController.setAutonomyLevel(autonomyLevel);
    } else if (!hasDecoupledAutonomyFields && autonomyMode !== undefined) {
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
      logInfo('[Daemon] JSON-RPC updating session tags for tool filtering', {
        sessionId: this.sessionController.getSessionId() ?? undefined,
        sessionTags: serializeSessionTagsForLog(tags),
      });
      this.sessionController.setTags(tags);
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
      modelSettings.reasoningEffort !== previousModelSettings.reasoningEffort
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
    const resolvedPath = await changeSessionWorkingDirectory(trimmedPath);
    this.refreshMcpListeners();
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
   * Returns the list of available MCP servers from the hardcoded registry.
   */
  private async handleListMcpRegistry(
    request: ListMcpRegistryRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_mcp_registry');

    try {
      const registryServers = getRegistryServers();

      // Transform to the schema format
      const servers = registryServers.map((server) => ({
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
   * Does NOT await `mcpService.start()`: the navigator renders this in
   * parallel with list_mcp_servers, so blocking it would defeat the
   * early-render behavior of list_mcp_servers. We kick start() off in the
   * background and return whatever tools are already known (empty during
   * the very first load). The UI refreshes on each MCP_STATUS_CHANGED
   * notification, so tools populate incrementally as servers come online.
   */
  private async handleListMcpTools(
    request: ListMcpToolsRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_mcp_tools');

    try {
      const mcpService = getMcpService();
      void mcpService.start().catch((error) => {
        logException(
          error,
          '[Daemon] JSON-RPC background MCP startup failed during list_mcp_tools'
        );
      });

      // Snapshot current tools without awaiting the initial bulk reload.
      // `getAllTools` would otherwise block here until every MCP server
      // finishes connecting (or hits its ~15s timeout); the UI refreshes
      // via MCP_STATUS_CHANGED notifications as servers come online.
      const toolsByServer = await mcpService.getAllToolsSnapshot({
        includeDisabled: true,
      });
      const userConfigs = mcpService.getUserMcpConfigs();

      // Flatten and transform to the schema format
      const tools: Array<{
        serverName: string;
        name: string;
        description?: string;
        isEnabled: boolean;
        isReadOnly?: boolean;
        inputSchema: {
          type: 'object';
          properties?: Record<string, unknown>;
          required?: string[];
        };
      }> = [];

      for (const [serverName, serverTools] of Object.entries(toolsByServer)) {
        const serverConfig = userConfigs[serverName];
        for (const tool of serverTools) {
          tools.push({
            serverName,
            name: tool.name,
            description: tool.description,
            isEnabled: isMcpToolAllowedByConfig(
              serverName,
              tool.name,
              serverConfig
            ),
            inputSchema: tool.inputSchema,
          });
        }
      }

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
          request.params.autonomyMode ?? currentSettings.autonomyMode,
        interactionMode:
          request.params.interactionMode ?? currentSettings.interactionMode,
        autonomyLevel:
          request.params.autonomyLevel ?? currentSettings.autonomyLevel,
        specModeModelId:
          request.params.specModeModelId ?? currentSettings.specModeModelId,
        additiveToolIds:
          mergeAdditionalToolIds(request.params) ??
          sessionService.getEnabledToolIds(),
        disabledToolIds:
          request.params.disabledToolIds ?? sessionService.getDisabledToolIds(),
        restrictToolIds:
          request.params.restrictToolIds ?? sessionService.getRestrictToolIds(),
        skipPermissionsUnsafe:
          request.params.skipPermissionsUnsafe ??
          getExecRuntimeConfig().getSkipAllConfirmations(),
        depth: request.params.depth,
      });

      this.protocolAdapter.emitResponse(request.id, {
        tools: buildToolCatalogResponse(selection, {
          includeSchemas: request.params.includeSchemas,
          toolIds: request.params.toolIds,
        }),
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
   * Does NOT await `mcpService.start()`: the initial bulk reload can take
   * up to ~15s when a remote server is unresponsive, and blocking the list
   * response makes the MCP navigator appear frozen. Instead we kick off
   * start() in the background and return the current best-effort state
   * (configured servers are shown as Connecting until they come online).
   * The UI keeps up via MCP_STATUS_CHANGED notifications fired from
   * SERVERS_RELOADING / SERVERS_RELOADED.
   */
  private async handleListMcpServers(
    request: ListMcpServersRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_mcp_servers');

    try {
      const mcpService = getMcpService();
      void mcpService.start().catch((error) => {
        logException(
          error,
          '[Daemon] JSON-RPC background MCP startup failed during list_mcp_servers'
        );
      });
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
    const { serverName, code, state } = request.params;

    logInfo('[Daemon] JSON-RPC handling submit_mcp_auth_code', {
      name: serverName,
      hasState: Boolean(state),
    });

    try {
      const mcpService = getMcpService();
      const resolved = mcpService.submitAuthCode({ serverName, code, state });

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
    const {
      serverName,
      error: providerError,
      errorDescription,
      state,
    } = request.params;

    try {
      const mcpService = getMcpService();
      const resolved = mcpService.submitAuthError({
        serverName,
        error: providerError,
        errorDescription,
        state,
      });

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

      const includeContent = request.params.includeContent !== false;
      const skills = await Promise.all(
        resolution.effectiveSkills.map(async (skill) => {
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
      const contextStats = await getContextStats();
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
      const breakdown = await buildContextBreakdown();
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

    try {
      const snapshotService = getFileSnapshotService();
      const sessionId = this.sessionController.getSessionId()!;
      const snapshotInfo = await snapshotService.getSnapshotsAfterBoundary(
        sessionId,
        messageId
      );

      this.protocolAdapter.emitResponse(request.id, {
        availableFiles: snapshotInfo.availableFiles.map((f) => ({
          filePath: f.filePath,
          contentHash: f.contentHash,
          size: f.size,
        })),
        createdFiles: snapshotInfo.createdFiles.map((f) => ({
          filePath: f.filePath,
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
    const { messageId, filesToRestore, filesToDelete, forkTitle } =
      request.params;
    logInfo('[Daemon] JSON-RPC handling execute_rewind', { messageId });
    this.ensureSessionInitialized();

    try {
      const snapshotService = getFileSnapshotService();
      const sessionService = getSessionService();
      const currentSessionId = sessionService.getCurrentSessionId()!;
      let restoredCount = 0;
      let deletedCount = 0;
      let failedRestoreCount = 0;
      let failedDeleteCount = 0;

      if (filesToRestore.length > 0) {
        const restoreResult = await snapshotService.restoreFiles(
          filesToRestore.map((f) => ({
            filePath: f.filePath,
            contentHash: f.contentHash,
            size: f.size,
            capturedAt: 0,
          }))
        );
        restoredCount = restoreResult.restored.length;
        failedRestoreCount = restoreResult.failed.length;
      }

      if (filesToDelete.length > 0) {
        const deleteResult = await snapshotService.deleteCreatedFiles(
          filesToDelete.map((f) => ({
            filePath: f.filePath,
            createdAt: 0,
          }))
        );
        deletedCount = deleteResult.deleted.length;
        failedDeleteCount = deleteResult.failed.length;
      }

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

      this.protocolAdapter.emitResponse(request.id, {
        newSessionId,
        restoredCount,
        deletedCount,
        failedRestoreCount,
        failedDeleteCount,
      });

      logInfo('[Daemon] JSON-RPC rewind executed', {
        newSessionId,
        count: restoredCount,
        deletedCount,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to execute rewind');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to execute rewind',
      });
    }
  }

  private async handleCompactSession(
    request: CompactSessionRequest
  ): Promise<void> {
    const { customInstructions, mode } = request.params;
    logInfo('[Daemon] JSON-RPC handling compact_session', {
      hasState: !!customInstructions,
    });
    this.ensureSessionInitialized();

    let ownsCompaction = false;
    try {
      const sessionService = getSessionService();
      const sessionId = this.sessionController.getSessionId()!;
      if (
        this.compactionInProgress ||
        this.isProcessing ||
        this.isAgentLoopInProgress ||
        this.messageQueue.length > 0 ||
        this.sessionController.getWorkingState() !== DroidWorkingState.Idle
      ) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'Wait for the current turn to finish before compressing.',
        });
        return;
      }

      this.compactionInProgress = true;
      ownsCompaction = true;
      const session = await sessionService.loadSession(sessionId, {
        autoRejectPermissionRequests:
          sessionService.autoRejectPermissionRequests(),
      });
      const messages = session.messages;
      if (messages.length === 0) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'Nothing to compact — the conversation is empty.',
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

      const compactionResult = await (
        mode === 'handoff' ? compactToNewSession : compactCurrentSession
      )({
        sessionId,
        messages,
        summarize,
        systemInfo,
        customInstructions,
      });

      if (!compactionResult) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: 'Failed to generate summary for compaction.',
        });
        return;
      }

      this.protocolAdapter.emitResponse(request.id, {
        newSessionId: compactionResult.newSessionId,
        removedCount: compactionResult.removedCount,
      });
      if (mode !== 'handoff') {
        agentEventBus.emit(AgentEvent.SessionCompacted, {
          sessionId,
          summaryId: compactionResult.compactionSummaryId,
          removedCount: compactionResult.removedCount,
          visibleBoundaryMessageId: compactionResult.visibleBoundaryMessageId,
        });
      }

      logInfo('[Daemon] JSON-RPC session compacted', {
        oldSessionId: sessionId,
        newSessionId: compactionResult.newSessionId,
        count: compactionResult.removedCount,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to compact session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to compact session',
      });
    } finally {
      if (ownsCompaction) {
        this.compactionInProgress = false;
        if (this.messageQueue.length > 0 && !this.isProcessing) {
          void this.processRequestQueue();
        }
      }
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
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to fork session',
      });
    }
  }

  private async handleRenameSession(
    request: RenameSessionRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling rename_session');
    this.ensureSessionInitialized();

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

  private async handleKillBackgroundProcess(
    request: KillBackgroundProcessRequest
  ): Promise<void> {
    this.ensureSessionInitialized();
    const sessionId = getSessionService().getCurrentSessionId();
    try {
      const killed = sessionId
        ? await backgroundProcessTracker.killSessionProcess(
            sessionId,
            request.params.processId
          )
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

  // ============================================================================
  // HELPERS
  // ============================================================================

  /**
   * Resolve this session's behavioral prompt for the next turn.
   *
   * The base prompt is derived from session tags rather than carried on the
   * wire, so it always matches the running binary and survives resume; only a
   * caller-supplied {@link SystemPromptConfig} (persisted in session settings) can
   * replace or extend it.
   */
  private getSystemPromptOverride(): string | undefined {
    const sessionService = getSessionService();
    const sessionTags = sessionService.getCurrentSessionTags();
    const decompSessionType = getDecompSessionTypeFromTags(sessionTags);
    const missionId =
      decompSessionType === DecompSessionType.Worker
        ? sessionService.getDecompMissionId()
        : undefined;
    const missionFileService = missionId
      ? getMissionFileService(missionId)
      : null;
    const missionDir = missionFileService?.getMissionDir();
    const workerSessionId =
      decompSessionType === DecompSessionType.Worker
        ? (this.sessionController.getSessionId() ?? undefined)
        : undefined;
    const feature = workerSessionId
      ? (missionFileService?.getFeatureForWorkerSessionSync(workerSessionId) ??
        undefined)
      : undefined;
    const override: string | undefined =
      decompSessionType === DecompSessionType.Orchestrator
        ? `${getSystemPrompt()}\n\n${getOrchestratorSystemPrompt()}`
        : decompSessionType === DecompSessionType.Worker
          ? `${getExecSystemPrompt()}\n\n${getWorkerSystemPrompt(missionDir, feature)}`
          : hasExecSessionTag(sessionTags)
            ? getExecSystemPrompt()
            : undefined;

    return resolveSessionSystemPrompt(override);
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
      ...this.getSandboxStatus(),
    };
  }

  private getSandboxStatus(): { sandbox?: SandboxStatus } {
    const status = getSandboxService().getStatus();
    if (!status.enabled) return {};
    return { sandbox: status };
  }

  private emitError(requestId: string | null, error: JsonRpcError): void {
    const response: JsonRpcBaseResponseFailure = {
      jsonrpc: JSONRPC_VERSION,
      type: 'response',
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: requestId,
      error,
    };
    this.wire.write(response);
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
    switch (event.reason) {
      case JsonRpcWireCloseReason.OutputClosed:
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
      this.protocolAdapter.getPendingAskUserRequests().length > 0 ||
      this.protocolAdapter.getPendingPermissions().length > 0
    ) {
      getSessionService().freezeTranscript();
    }

    this.wire.closeInput();
    await this.shutdown();
    resolve();
  }

  private setupOneShotWireHandler(resolve: () => void): void {
    this.wireCloseUnsubscribe = this.wire.onClose((event) => {
      if (event.reason !== JsonRpcWireCloseReason.Signal) {
        return;
      }
      void this.handleWireClose(event, resolve);
    });
  }

  private requestOwnerLossShutdown(resolve: () => void): void {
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
   * An owner that stops the turn as it exits (a TUI does) asked for that
   * stop, so the turn records its cancellation before the transcript
   * freezes, and resume finds the turn cancelled rather than in flight. The
   * process holds its exit for the record. A worker runs no exit schedule,
   * so the wait carries its own bound.
   */
  private recordOwnerRequestedStop(): Promise<void> {
    if (!this.wasInterrupted || !this.activeTurnSettledPromise) {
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

      this.protocolAdapter.tryHandleToolingResponse(responseResult.data);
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

  private shutdown(
    mode: WorkerShutdownMode = WorkerShutdownMode.Graceful
  ): Promise<void> {
    return this.workerLifecycle.requestShutdown(mode, () =>
      this.performShutdown()
    );
  }

  private async performShutdown(): Promise<void> {
    // Release the turn-host slot before consuming the queue: a queued
    // background completion never ran, so stamping a failure outcome for it
    // below would read as "delivered" to the injector's durable-completion
    // check. Rejecting keeps the completion owed and hands it to the
    // injector's retry on the next live host.
    this.unregisterSessionTurnHost();
    const queuedMessages = this.messageQueue.flatMap((item) =>
      item.kind === 'message' ? [item.request] : []
    );
    this.messageQueue = [];
    for (const request of queuedMessages) {
      await this.notifyAcceptedMessageFailure(
        new MetaError(
          'Child process shut down before starting the queued turn'
        ),
        request.params.messageId
      );
    }
    logInfo('[Daemon] JSON-RPC shutting down', {
      length: this.messageQueue.length,
      count: this.pendingRequestCount,
      isLoading: this.isProcessing,
    });

    // A SessionStart command can outlive the session's startup wait budget.
    // Abort and join it before waiting for active requests: the scope's
    // disposal would otherwise wait behind this runner's shutdown.
    await getSessionService().cancelSessionStartHookExecutions();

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
        count: this.pendingRequestCount,
        isLoading: this.isProcessing,
      });
      await this.emitProcessExitCompletionForActiveTurn();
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
      this.pendingRequestCount > 0 ||
      this.workerLifecycle.getActiveRequest() !== undefined
    );
  }

  private async interruptActiveRequestBefore(deadline: number): Promise<void> {
    if (!this.interruptAgent) {
      return;
    }

    try {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.interruptAgent(),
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
