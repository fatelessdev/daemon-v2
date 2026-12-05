import path from 'node:path';

import { COMPUTER_ID_REGEX } from '@factory/common/api/v0/computers';
import {
  convertMessageEventToFactoryDroidMessage,
  MachineConnectionType,
  ROOT_MESSAGE_ID,
  SESSION_PLACEHOLDER_TITLE,
  SessionPrivacyLevel,
} from '@factory/common/session';
import { TokenUsage } from '@factory/common/session/settings';
import { SessionTitleAutoStage } from '@factory/common/session/summary';
import { type MissionModelSettings } from '@factory/common/settings';
import { DroidMode, DroidSubMode } from '@factory/common/shared';
import {
  ModelTransitionDetail,
  ModelTransitionSlot,
  ModelTransitionSource,
} from '@factory/droid-core/llms/client/enums';
import { logModelTransition } from '@factory/droid-core/llms/client/factory-router-routing';
import { InvalidSessionCwdError } from '@factory/droid-sdk';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DecompSessionType,
  DroidWorkingState,
  MissionState,
  type InitializeSessionParams,
  type LoadSessionResult,
  type MissionSnapshot,
  type SandboxStatus,
  type SessionStartCause,
  SessionTitleUpdateType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  SessionLocation,
  type SessionArtifact,
  SessionSource,
  SessionTag,
  type SessionTagPatch,
  type SystemPromptConfig,
} from '@factory/droid-sdk-core/protocol/session';
import {
  FactoryDroidMessage,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionMode,
  ToolExecutionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  deriveSessionAttributionFromPlatform,
  getFactoryCreateSessionSpanAttributes,
  getFactorySessionAttributionAttributes,
  isMeaningfulSessionSource,
  OtelTracing,
  SessionLoadPhase,
  SessionOrigin,
  SpanName,
} from '@factory/logging/tracing';
import {
  CheckoutRemovalInProgressError,
  claimCheckout,
  type CheckoutHold,
} from '@factory/runtime/git';
import { expandTilde } from '@factory/runtime/shell';
import {
  deriveAutonomyMode,
  hasDecoupledInteractionSettings,
  resolveInteractionSettingsWithLegacyFallback,
} from '@factory/utils/autonomy';
import { withTimeout } from '@factory/utils/function/timeout';
import {
  FUSION_PRESET,
  getBaseVariant,
  isCustomModelID,
  isRouterModel,
} from '@factory/utils/llm';
import {
  deriveSessionListingFallbackTitle,
  getSettingChangeNoticeMessageId,
} from '@factory/utils/messages';
import {
  getPullRequestReviewTitleFormatter,
  hasExecSessionTag,
} from '@factory/utils/session';

import { getConnectorBackendScope } from '@/api/config';
import { findBackendSession } from '@/api/sessions';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { resolveSummarySuffixStart } from '@/hooks/compaction/CompactionManager';
import {
  findHistoryWriter,
  getLatestSummaryMetaFromSession,
  hasUnreadableRetainedImages,
  isAnchoredAtLastMessage,
  resolveDestinationToolExecutionMode,
  serializeAndPersistForProviderSwitch,
} from '@/hooks/compaction/providerSwitchUtils';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { getI18n, loadUserLocale } from '@/i18n';
import { isModelFeatureFlagEnabled } from '@/models/availability';
import {
  getTuiModelConfig,
  getTuiModelDisplayInfo,
  predictModelSwitchEffects,
} from '@/models/config';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
import {
  assertFusionSessionEligible,
  isFusionActive,
  isFusionEligible,
} from '@/models/fusion';
import {
  prepareScriptSessionRecovery,
  startDeadScriptRunReap,
} from '@/repl/ScriptRuns';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { holdSessionHost } from '@/services/daemon/sessionHostExclusion';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { OrgPolicyAsk } from '@/services/enums';
import {
  getLocalMachineIdentity,
  isRowOnAnotherMachine,
} from '@/services/machines/utils';
import { getMcpService } from '@/services/mcp/McpService';
import { convertFactoryDroidMessageToLocallyPersistedMessage } from '@/services/message-converters';
import {
  getActiveMigrationRecord,
  getMigrationPaths,
} from '@/services/migration/store';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import {
  isMissionRunnerActive,
  killWorkerSession,
  reconcileMissionStateAfterSessionLoad,
} from '@/services/mission/missionRunnerOperations';
import {
  getDecompSessionTypeFromTags,
  upsertMissionSessionTag,
} from '@/services/mission/sessionTags';
import { isSentInRequest } from '@/services/requestHistory';
import { getSessionService } from '@/services/SessionService';
import { generateAndUpdateSessionTitle } from '@/services/SessionTitleGenerator';
import {
  getSettingsService,
  withModelResolutionSettingsView,
} from '@/services/SettingsService';
import type {
  DroidSession,
  SessionAutonomy,
  SessionStartHookParams,
} from '@/services/types';
import { classifySessionKind } from '@/telemetry/system/initCliTracing';
import {
  invalidateConnectorToolsReminderCache,
  refreshConnectorToolsCache,
} from '@/tools/executors/client/connectors/connector-tools-selection';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
import { ModelRefusalReason } from '@/utils/enums';
import {
  ModelRefusedError,
  SessionNotFoundError,
  SessionOnAnotherMachineError,
} from '@/utils/errors';
import { loadMissionStateWithDetails } from '@/utils/loadMissionState';
import { persistSystem } from '@/utils/messages/persistSystem';
import {
  getModelPolicyRejectionMessage,
  resolveExplicitModelSlots,
} from '@/utils/modelResolution';
import {
  enterWorkingDirectory,
  prepareSettingsForSession,
  resolveWorkingDirectoryPath,
  startPluginInstallPass,
} from '@/utils/sessionCwd';
import { formatForkSessionTitle } from '@/utils/sessionFork';
import { getFirstVisibleUserTurn } from '@/utils/sessionTitleSource';
import { recordRuntimeLatency } from '@/utils/startupLatency';
import { generateUUID } from '@/utils/uuid';

/**
 * Refuses a session the backend places on another machine, which holds its
 * transcript: a same-id session here would take over its record and strand
 * it. A failed lookup other than one finding nothing fails the load.
 */
async function refuseSessionOnAnotherMachine(sessionId: string): Promise<void> {
  const row = await findBackendSession(sessionId);
  if (!row || !isRowOnAnotherMachine(row, await getLocalMachineIdentity())) {
    return;
  }
  throw new SessionOnAnotherMachineError(
    getI18n().t('errors:agent.sessionOnAnotherMachine', { sessionId }),
    { sessionId }
  );
}

import type { HbSandbox } from '@/sandbox/hackbotAirgapPolicy';

/**
 * Copies live conversation messages for a load response. Messages a turn
 * added in this process carry no seq in memory, so each takes its transcript
 * record's seq: a client merging this snapshot with cached or paged history
 * orders by seq alone.
 */
export function cloneLiveSessionMessages(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const sessionService = getSessionService();
  return messages.map((message) => {
    const seq =
      message.seq ?? sessionService.getPersistedMessageSeq(message.id);
    return {
      ...message,
      ...(seq !== undefined ? { seq } : {}),
      content: Array.isArray(message.content)
        ? message.content.map((block) =>
            block && typeof block === 'object' ? { ...block } : block
          )
        : message.content,
    };
  });
}

/**
 * Detached: the pass dedupes per cwd inside the marketplace manager (the
 * daemon's own startup pass and other sessions in this directory join it),
 * and nothing on the session path awaits it.
 */
function installPluginsAndReconcileMcp(workingDirectory: string): void {
  void getMcpService().reconcileAfterPluginInstall(
    startPluginInstallPass(workingDirectory)
  );
}

/**
 * Moves into the folder a session runs in. A folder that cannot be entered
 * is logged and leaves the working directory where it was.
 */
async function enterSessionCwd(
  sessionId: string,
  cwdToEnter: string | undefined
): Promise<{ cwdChanged: boolean; enteredCwd: string | undefined }> {
  if (!cwdToEnter) return { cwdChanged: false, enteredCwd: undefined };
  const expandedCwd = expandTilde(cwdToEnter);
  try {
    const cwdChanged = await enterWorkingDirectory(expandedCwd);
    if (cwdChanged) {
      logInfo('[SessionController] Changed directory on session load', {
        sessionId,
        after: expandedCwd,
      });
    }
    return { cwdChanged, enteredCwd: expandedCwd };
  } catch (error) {
    logException(
      error,
      '[SessionController] Failed to change directory on session load'
    );
    return { cwdChanged: false, enteredCwd: undefined };
  }
}

/**
 * Moves into the folder of a session that was loaded while the folder could
 * not be entered, and prepares the folder's settings and plugins as that
 * load would have. A folder that still cannot be entered, or that this
 * process is already in, changes nothing.
 */
export async function moveIntoSessionFolder(
  sessionId: string,
  folder: string
): Promise<void> {
  const { cwdChanged, enteredCwd } = await enterSessionCwd(sessionId, folder);
  if (!cwdChanged || !enteredCwd) return;
  await prepareSettingsForSession(true);
  installPluginsAndReconcileMcp(enteredCwd);
}

function shouldRecordJsonRpcInitMetrics(): boolean {
  const runtime = getDroidRuntimeService();
  return (
    runtime.getDroidMode() === DroidMode.InteractiveCLI &&
    runtime.getDroidSubMode() === DroidSubMode.JsonRpc
  );
}

/**
 * SessionSettings represents the current settings state for a session.
 * This is the single source of truth that both services and adapters reference.
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface SessionSettings {
  modelId: string;
  reasoningEffort: ReasoningEffort;
  /** Concrete pick when the active slot is a router; see protocol schema. */
  routedModelId?: string;
  routedReasoningEffort?: ReasoningEffort;
  /** @deprecated Use interactionMode + autonomyLevel instead. */
  autonomyMode: AutonomyMode;
  interactionMode?: DroidInteractionMode;
  autonomyLevel?: AutonomyLevel;
  specModeModelId?: string | null;
  specModeReasoningEffort?: ReasoningEffort | null;
  missionSettings?: MissionModelSettings;
  tags?: SessionTag[];
  enabledToolIds?: string[];
  disabledToolIds?: string[];
  restrictToolIds?: string[];
  toolExecutionMode?: ToolExecutionMode;
  allowSubagentsInScripts?: boolean;
  sandbox?: SandboxStatus;
  compactionThresholdCheckEnabled?: boolean;
  systemPrompt?: SystemPromptConfig;
  subagentsInheritSystemPrompt?: boolean;
  migrationActive?: boolean;
  /** The active migration's records directory on the session's machine. */
  migrationDirectory?: string;
  /** An orchestrator's local shared folder, sent when it is created. */
  sharedFolderPath?: string;
  /** Derived from the local restore record so clients never see the previous models. */
  hasPendingStandardRestore?: boolean;
  /** Artifacts the session created through integrations (PRs, issues, pages). */
  artifacts?: SessionArtifact[];
  /**
   * Read: present only while the session may use Fusion, true while active.
   * As an initial setting: true stores the Fusion selection.
   */
  fusion?: boolean;
}

/** A new session's settings; a `null` level saves none, as a copy's does. */
type CreateSessionSettings = Omit<
  Partial<SessionSettings>,
  'reasoningEffort'
> & {
  reasoningEffort?: ReasoningEffort | null;
};

/**
 * Parameters for creating a new session
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface CreateSessionParams {
  sessionId?: string;
  cwd?: string;
  workspaceId?: string;
  machineId?: string;
  skipRemoteCreation?: boolean;
  /** First user message for session title generation */
  firstUserMessage?: string;
  /** Initial settings to apply (overrides defaults) */
  initialSettings?: CreateSessionSettings;
  /** See the session service's `orgPolicyAsk`. */
  orgPolicyAsk?: OrgPolicyAsk;
  /**
   * Carry the current session's model + autonomy selection into the new
   * session instead of resetting to account/session defaults. Any explicit
   * `initialSettings` still take precedence.
   */
  preserveSessionSettings?: boolean;
  /** Decomposition session type (orchestrator or worker) */
  decompSessionType?: DecompSessionType;
  /** Decomposition mission ID (for linking workers to orchestrator) */
  decompMissionId?: string;
  /** Session location for delegations (e.g., LinearAgentDelegation) */
  sessionLocation?: SessionLocation;
  /** Session source metadata for delegations */
  sessionSource?: SessionSource;
  /** Explicit root session origin propagated from the parent process. */
  sessionOriginHint?: SessionOrigin;
  /** Session tags for categorization */
  tags?: SessionTag[];
  privacyLevel?: SessionPrivacyLevel | 'private' | 'organization';
  /** Active organization that owns the new local session. */
  organizationId?: string;
  /** Parent session ID for linking child/subagent sessions to their parent */
  callingSessionId?: string;
  /**
   * Session this one continues, written to session_start `parent` (as
   * compaction handoffs do). Unlike `callingSessionId`, it does not make the
   * new session a subagent child.
   */
  parentSessionId?: string;
  /** Parent tool use ID that spawned this subagent session */
  callingToolUseId?: string;
  /** What the new session's first SessionStart run reports. */
  startCause?: SessionStartCause;
  /** Session title override (e.g., for Task tool subagents) */
  title?: string;
  /** Additional tool IDs to enable for this session */
  enabledToolIds?: string[];
  /** Tool IDs explicitly disabled for this session */
  disabledToolIds?: string[];
  /** Restrictive allowlist: agent may only use these tools for this session */
  restrictToolIds?: string[];
  /** Autonomy this run applies to the session without saving it. */
  runAutonomy?: SessionAutonomy;
  /** Whether this run bypasses confirmations, applied once the session exists. */
  skipPermissionsUnsafe?: boolean;
  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Defaults to false (forwarded); headless
   * entry points opt in. Inherited by spawned children via their initialize
   * params.
   */
  autoRejectPermissionRequests?: boolean;
  /** When true, Factory-provided builtin skills are unavailable. */
  disableBuiltinSkills?: boolean;
  /** Daemon (Hackbot ADR-0003): persisted per-session skill allowlist. */
  allowedSkills?: string[];
  /** Daemon (Hackbot ADR-0003): persisted per-session Droid Shield override. */
  droidShieldEnabled?: boolean;
  /** Daemon (Hackbot ADR-0003): persisted per-session sandbox profile. */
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
  /** Daemon (Hackbot HQ): persisted per-session workstream profile. */
  workstreamProfile?: 'hackbot-hq';
  /**
   * Another session's transcript events the new session starts with, as the
   * agent's conversation and on disk. Requires `sessionId`.
   */
  importedHistory?: InitializeSessionParams['importedHistory'];
  /**
   * As {@link LoadSessionParams.hasActiveLiveTurn}, for a create that adopts
   * the current session, and for one that starts a new transcript without
   * imported history while a turn is queued or in flight: that turn keeps
   * the conversation it runs on.
   */
  hasActiveLiveTurn?: () => boolean;
  /**
   * Called when the create replaced the previous session: it started a new
   * transcript and no turn was queued or in flight.
   */
  onFreshStart?: () => void;
  /**
   * Called with each row the create writes to the transcript for the user,
   * as it is written: its model fallback notice, then its SessionStart hook
   * row and notices. A SessionStart run that outlives the create still
   * reports its rows.
   */
  onStartRow?: (row: FactoryDroidMessage) => void;
}

/**
 * Parameters for loading an existing session
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface LoadSessionParams {
  sessionId: string;
  /**
   * Show a session whose daemon worker is already running (a droid opened
   * from the Droids view): no resume hooks, migrations or recovery writes.
   */
  displayOnly?: boolean;
  /**
   * Load snapshot of a droid another machine's daemon runs. The session is
   * shown from it alone, without local session files or a cwd change.
   */
  remoteSnapshot?: LoadSessionResult;
  loadAllMessages?: boolean;
  /** Client surface this load originates from (TUI, desktop, web, ...). */
  sessionOriginHint?: SessionOrigin;
  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Defaults to false (forwarded).
   */
  autoRejectPermissionRequests?: boolean;
  /** When true, Factory-provided builtin skills are unavailable. */
  disableBuiltinSkills?: boolean;
  /**
   * Directory to enter for the session in place of the one it persisted,
   * such as a resume's `--cwd`.
   */
  cwd?: string;
  /** Session source metadata re-indicated by the resuming client (in-memory). */
  sessionSource?: SessionSource;
  /** Session location re-indicated by the resuming client (in-memory). */
  sessionLocation?: SessionLocation;
  /** Autonomy the run applies to the session without saving it. */
  runAutonomy?: SessionAutonomy;
  /**
   * Additional runtime signal that the current session has a turn queued or
   * in flight, ORed with the controller's own working state (which AgentLoop
   * flips on every runtime). Only needed by runtimes that see turn activity
   * before the loop starts, e.g. the exec runner's message queue. When the
   * combined signal fires for a load of the current session, live in-memory
   * state is served and never rewritten from disk, even while the
   * conversation manager is still empty during turn startup (AC-597).
   * Consulted again at write time so a turn that starts during the disk read
   * is also protected.
   */
  hasActiveLiveTurn?: () => boolean;
}

/**
 * Result of loading a session
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface LoadedSessionResult {
  sessionId: string;
  /**
   * The folder the session runs in: the one a local load entered, or a
   * remote droid's own. Unset when a local load stays in the current folder
   * because the transcript names no folder or its folder cannot be entered.
   */
  cwd?: string;
  hostId?: string;
  updatedAt?: number;
  settings: SessionSettings;
  /**
   * The live conversation where the load answered from it or kept it; else
   * the transcript as this load read it, before its SessionStart hooks ran,
   * so without the rows they wrote.
   */
  messages: FactoryDroidMessage[];
  title?: string;
  callingSessionId?: string;
  callingToolUseId?: string;
  decompSessionType?: DecompSessionType;
  decompMissionId?: string;
  missionSnapshot?: MissionSnapshot | null;
  tokenUsage?: TokenUsage;
  /** {@link tokenUsage} plus every subagent session this session spawned. */
  inclusiveTokenUsage?: TokenUsage;
  lastCallTokenUsage?: Pick<
    TokenUsage,
    'inputTokens' | 'outputTokens' | 'cacheReadTokens'
  >;
  /** Share of the context window the last call filled (0-1). */
  contextUsageRatio?: number;
  uiRenderCutoffMessageId?: string | null;
}

/**
 * The last call's usage for a load result: absent before any call. Counts the
 * proxy withheld arrive as zeros beside the ratio, so the client still learns
 * a call happened.
 */
function toLoadedLastCallUsage(
  sessionService: ReturnType<typeof getSessionService>
): Pick<LoadedSessionResult, 'lastCallTokenUsage' | 'contextUsageRatio'> {
  const lastCallTokenUsage = sessionService.getLastCallTokenUsage();
  const contextUsageRatio = sessionService.getContextUsageRatio();
  const hasUsage =
    contextUsageRatio !== undefined ||
    computeLastCallCompactionTokens(lastCallTokenUsage) > 0;
  return {
    lastCallTokenUsage: hasUsage ? lastCallTokenUsage : undefined,
    contextUsageRatio,
  };
}

/** The usage figures a load reports beside the session's own total. */
function reportedTokenUsage(tokenUsage: TokenUsage | undefined) {
  const sessionService = getSessionService();
  return {
    // CLI-1143: carry the restored last-call usage so a resumed session shows
    // context usage before its first turn (mirrors cumulative tokenUsage).
    ...toLoadedLastCallUsage(sessionService),
    // Subagent spend is billed to this session, so the client-facing cost
    // readout needs the rolled-up figure. Loading a session deliberately does
    // not emit a token-usage notification, making this response the only
    // carrier for the resumed value (APP-1583).
    inclusiveTokenUsage: tokenUsage
      ? sessionService.getInclusiveTokenUsage(tokenUsage)
      : undefined,
  };
}

/** A session's tags name its mission type before its saved record does. */
function currentDecompSessionType() {
  const sessionService = getSessionService();
  return (
    getDecompSessionTypeFromTags(sessionService.getCurrentSessionTags()) ??
    sessionService.getDecompSessionType()
  );
}

/**
 * The loaded session as the reply to its load reports it, read in the step
 * that writes the reply. A turn keeps running while the load awaits, so while
 * the session is still current, what that turn can change is read again: the
 * reply then holds what every notification written before it describes. The
 * title is a bounded read of the transcript's first record; when that yields
 * none the load's title answers, since the loader also accepts a summary
 * behind other records. A superseded load has no coherent worker snapshot.
 */
export function readSessionForReply(
  loaded: LoadedSessionResult
): LoadedSessionResult | undefined {
  const sessionService = getSessionService();
  if (sessionService.getCurrentSessionId() !== loaded.sessionId)
    return undefined;
  const tokenUsage = sessionService.getTokenUsage();
  return {
    ...loaded,
    title: sessionService.getSessionTitle(loaded.sessionId) ?? loaded.title,
    decompSessionType: currentDecompSessionType(),
    tokenUsage,
    ...reportedTokenUsage(tokenUsage),
  };
}

enum HistoricalSessionTitleRetryMode {
  None = 'none',
  Standard = 'standard',
  Fork = 'fork',
  FirstMessageFallback = 'first_message_fallback',
}

/**
 * Result of a model switch operation
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface ModelSwitchResult {
  success: boolean;
  compactionPerformed: boolean;
  error?: string;
}

/**
 * Result of an MCP operation
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface McpOperationResult {
  success: boolean;
  error?: string;
}

/**
 * SessionController provides unified session lifecycle and settings management
 * for all execution modes (TUI, StreamingJSONRPC, ACP).
 *
 * It acts as the single source of truth for:
 * - Current session ID
 * - Session settings (model, reasoning effort, autonomy mode, spec mode)
 * - Working state (idle, streaming, waiting for confirmation, etc.)
 *
 * All modes should use SessionController instead of directly manipulating
 * ModeService, SettingsService, and SessionService for settings.
 */

// Applying it anyway would put the switch's model and lock on the session
// that became current, or over the newer switch, while it read the summary.
function supersededSwitch(): ModelSwitchResult {
  return {
    success: false,
    compactionPerformed: false,
    error: getI18n().t('common:appMessages.modelSwitchFailed'),
  };
}

/**
 * Converts controller-level settings to the overrides SessionService bakes
 * into a new session's initial synchronous write (avoids a race between async
 * applySettings writes and a subsequent synchronous loadSession read; see
 * FAC-17999). When only the legacy autonomyMode is provided, derives
 * interactionMode/autonomyLevel so they are included in that write.
 */
export function toSessionServiceInitialSettings(
  settings: CreateSessionSettings
) {
  // An explicit pick; creation caps it to the org maximum.
  const resolved = resolveInteractionSettingsWithLegacyFallback(
    {
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
      autonomyMode: settings.autonomyMode,
    },
    undefined
  );
  return {
    model: settings.modelId,
    reasoningEffort: settings.reasoningEffort,
    interactionMode: resolved.interactionMode,
    autonomyLevel: resolved.autonomyLevel,
    specModeModel: settings.specModeModelId,
    specModeReasoningEffort: settings.specModeReasoningEffort,
    compactionThresholdCheckEnabled: settings.compactionThresholdCheckEnabled,
    ...(settings.toolExecutionMode !== undefined && {
      toolExecutionMode: settings.toolExecutionMode,
    }),
    ...(settings.allowSubagentsInScripts !== undefined && {
      allowSubagentsInScripts: settings.allowSubagentsInScripts,
    }),
    ...(settings.systemPrompt !== undefined && {
      systemPrompt: settings.systemPrompt,
    }),
    ...(settings.subagentsInheritSystemPrompt !== undefined && {
      subagentsInheritSystemPrompt: settings.subagentsInheritSystemPrompt,
    }),
    ...(settings.fusion === true && { fusion: true }),
  };
}

const CONNECTOR_TOOL_CATALOG_REFRESH_TIMEOUT_MS = 30_000;

export class SessionController {
  private workingState: DroidWorkingState = DroidWorkingState.Idle;

  private connectorToolCatalogRefresh: Promise<void> | undefined;

  private connectorToolCatalogRefreshGeneration = 0;

  private completedConnectorToolCatalogRefreshGeneration = 0;

  /** Bumped per slot by each model switch, so an older one waiting on a read cannot commit over it. */
  private readonly modelSwitchGenerations = { main: 0, spec: 0 };

  /**
   * Coalesce concurrent requests, but repeat connector discovery if a newer
   * mutation arrives during a refresh. MCP uses its own lifecycle.
   */
  refreshConnectorToolCatalog(): Promise<void> {
    this.connectorToolCatalogRefreshGeneration += 1;
    invalidateConnectorToolsReminderCache(getConnectorBackendScope());
    return this.startConnectorToolCatalogRefresh();
  }

  private startConnectorToolCatalogRefresh(): Promise<void> {
    if (this.connectorToolCatalogRefresh)
      return this.connectorToolCatalogRefresh;
    const refresh = (async () => {
      const deadline = Date.now() + CONNECTOR_TOOL_CATALOG_REFRESH_TIMEOUT_MS;
      let generation: number;
      do {
        generation = this.connectorToolCatalogRefreshGeneration;
        try {
          await withTimeout(
            refreshConnectorToolsCache(),
            Math.max(0, deadline - Date.now())
          );
        } catch (error) {
          logWarn('[Session] Connector catalog refresh did not complete', {
            cause: error,
          });
        } finally {
          this.completedConnectorToolCatalogRefreshGeneration = generation;
        }
      } while (
        generation !== this.connectorToolCatalogRefreshGeneration &&
        Date.now() < deadline
      );
    })().finally(() => {
      if (this.connectorToolCatalogRefresh === refresh)
        this.connectorToolCatalogRefresh = undefined;
    });
    this.connectorToolCatalogRefresh = refresh;
    return refresh;
  }

  async waitForConnectorToolCatalogRefresh(): Promise<void> {
    while (
      this.connectorToolCatalogRefresh ||
      this.completedConnectorToolCatalogRefreshGeneration <
        this.connectorToolCatalogRefreshGeneration
    ) {
      await this.startConnectorToolCatalogRefresh();
    }
  }

  private static getCurrentModeState(): {
    autonomyMode: AutonomyMode;
    interactionMode: DroidInteractionMode;
    autonomyLevel: AutonomyLevel;
  } {
    // Clients edit and write these back, and /clear seeds the next session
    // from them: project the saved autonomy, never a run's or the bypass's.
    const sessionSvc = getSessionService();
    const interactionMode = sessionSvc.getSavedInteractionMode();
    const autonomyLevel = sessionSvc.getSavedAutonomyLevel();
    const autonomyMode = deriveAutonomyMode(interactionMode, autonomyLevel);

    return {
      autonomyMode,
      interactionMode,
      autonomyLevel,
    };
  }

  /**
   * Kill a worker session. Updates mission state and interrupts both the worker
   * and the current orchestrator execution.
   * @param workerSessionId The worker session to kill
   * @param interruptCallback Callback to interrupt current orchestrator execution
   */
  async killWorkerSession(
    workerSessionId: string,
    interruptCallback: () => Promise<void>
  ): Promise<void> {
    const missionId =
      getSessionService().getDecompMissionId() ?? this.getSessionId();
    if (!missionId) {
      throw new Error('No active session');
    }

    // Update mission state and interrupt the worker
    await killWorkerSession({ missionId, workerSessionId });

    // Interrupt current execution (e.g., StartMissionRun tool waiting for worker)
    if (interruptCallback) {
      await interruptCallback();
    }
  }

  /**
   * Get the current session ID (delegates to SessionService)
   */
  getSessionId(): string | null {
    return getSessionService().getCurrentSessionId();
  }

  getSessionHostId(): string | undefined {
    return getSessionService().getCurrentSessionHostId();
  }

  /**
   * Get current settings.
   * Reads model/reasoning/spec from SessionService effective getters
   * (session -> transient -> global) and includes the latest mission settings
   * owned by SessionService when available.
   */
  getSettings(): Readonly<SessionSettings> {
    const sessionService = getSessionService();
    const sessionId = sessionService.getCurrentSessionId();
    const modeState = SessionController.getCurrentModeState();
    const routed = sessionService.getRoutedModelSelection();
    const migrationActive = Boolean(
      sessionId && getActiveMigrationRecord(sessionId)
    );

    // Protocol surfaces forward this to clients; `modelId` must carry the
    // user's literal selection ("Auto Model"); the routed concrete pick
    // travels separately in `routedModelId`.
    return {
      modelId: sessionService.getDisplayModel(),
      reasoningEffort: sessionService.getDisplayReasoningEffort(),
      routedModelId: routed?.modelId,
      routedReasoningEffort: routed?.reasoningEffort,
      autonomyMode: modeState.autonomyMode,
      interactionMode: modeState.interactionMode,
      autonomyLevel: modeState.autonomyLevel,
      specModeModelId: sessionService.hasSpecModeModel()
        ? sessionService.getDisplaySpecModeModel()
        : undefined,
      specModeReasoningEffort: sessionService.hasSpecModeModel()
        ? sessionService.getDisplaySpecModeReasoningEffort()
        : undefined,
      missionSettings: sessionService.getMissionSettings(),
      // Clients seed their session store's tags from create/load responses
      // and get no later notification for them, so a resumed Mission session
      // would otherwise lose its mission tag until the daemon restarts it.
      ...(sessionService.getCurrentSessionTags() !== undefined && {
        tags: sessionService.getCurrentSessionTags(),
      }),
      enabledToolIds: sessionService.getEnabledToolIds(),
      disabledToolIds: sessionService.getDisabledToolIds(),
      restrictToolIds: sessionService.getRestrictToolIds(),
      toolExecutionMode: sessionService.getToolExecutionMode(),
      allowSubagentsInScripts: sessionService.getAllowSubagentsInScripts(),
      compactionThresholdCheckEnabled:
        sessionService.getCompactionThresholdCheckEnabled(),
      systemPrompt: sessionService.getSystemPrompt(),
      subagentsInheritSystemPrompt:
        sessionService.getSubagentsInheritSystemPrompt(),
      migrationActive,
      ...(migrationActive &&
        sessionId && {
          migrationDirectory: getMigrationPaths(sessionId).directory,
        }),
      hasPendingStandardRestore:
        sessionService.hasPendingStandardRestoreRecord(),
      ...(sessionService.getSessionArtifacts().length > 0 && {
        artifacts: [...sessionService.getSessionArtifacts()],
      }),
      ...(isFusionEligible(sessionService) && {
        fusion: isFusionActive(sessionService),
      }),
    };
  }

  /**
   * Get current working state
   */
  getWorkingState(): DroidWorkingState {
    return this.workingState;
  }

  /**
   * Whether the current session has a turn queued or in flight: the
   * controller's own working state (flipped by AgentLoop on every runtime),
   * or `runtimeTurnSignal` as {@link LoadSessionParams.hasActiveLiveTurn}
   * describes it.
   */
  private hasActiveLiveTurn(
    runtimeTurnSignal: (() => boolean) | undefined
  ): boolean {
    return (
      this.workingState !== DroidWorkingState.Idle ||
      (runtimeTurnSignal?.() ?? false)
    );
  }

  /**
   * Validates explicit model slots for a strict SDK start before any runner
   * or controller mutations (clearing notices, MCP callbacks, session origin,
   * working directory, or settings). It is the start's only model refusal:
   * a policy that lands after it moves the model as for any session. A start
   * that stays in this process's folder asks for org policy first and checks
   * under the answer; `orgPolicyAsk` is `Asked` when that ask ran a load, so
   * the create does not ask again, and a refusal right after it does not
   * load again: after an ask that finished it reads that load's outcome;
   * after one that ran out its wait it reads the policy held, with the load
   * still in flight, where a refetch would wait for it. Otherwise it is
   * `Owed` and the create asks (see `OrgPolicyAsk`). Returns the
   * canonicalized model overrides, empty when no model slot was named or the
   * start adopts.
   */
  async preflightStrictModelSelection(params: {
    sessionId?: string;
    cwd?: string;
    importedHistory?: CreateSessionParams['importedHistory'];
    initialSettings?: Partial<SessionSettings>;
    skipAdoptCheck?: boolean;
  }): Promise<{
    models: Partial<Pick<SessionSettings, 'modelId' | 'specModeModelId'>>;
    orgPolicyAsk: OrgPolicyAsk;
  }> {
    const requests: Array<{
      slot: 'model' | 'specModeModel';
      requested: string;
    }> = [];
    if (typeof params.initialSettings?.modelId === 'string') {
      requests.push({
        slot: 'model',
        requested: params.initialSettings.modelId,
      });
    }
    if (typeof params.initialSettings?.specModeModelId === 'string') {
      requests.push({
        slot: 'specModeModel',
        requested: params.initialSettings.specModeModelId,
      });
    }
    if (requests.length === 0) {
      return { models: {}, orgPolicyAsk: OrgPolicyAsk.Owed };
    }

    const targetCwd = params.cwd
      ? this.resolveRequestedSessionCwd(params.cwd)
      : getAgentWorkingDirectory();

    if (params.sessionId && !params.skipAdoptCheck) {
      const existingSessionPath =
        await getSessionService().findTranscriptToAdopt({
          sessionId: params.sessionId,
          cwd: targetCwd,
          searchFrom: targetCwd,
          importsHistory: Boolean(params.importedHistory),
        });
      if (existingSessionPath) {
        return { models: {}, orgPolicyAsk: OrgPolicyAsk.Owed };
      }
    }

    let orgPolicyLoaded = false;
    if (targetCwd === getAgentWorkingDirectory()) {
      await getSettingsService().initialize();
      orgPolicyLoaded =
        await getSettingsService().askOrgPolicyForSessionStart();
    }

    const result = await withModelResolutionSettingsView(
      targetCwd,
      (settingsView) =>
        resolveExplicitModelSlots(requests, {
          settingsView,
          deferAppliedFallbackLog: true,
          orgPolicyLoaded,
          refuseBlockedCustomModels: true,
        })
    );
    if (result.kind === 'unknown') {
      throw new ModelRefusedError(
        ModelRefusalReason.Unknown,
        `Unknown model: ${result.requested}`
      );
    }
    if (result.kind === 'policy_blocked') {
      throw new ModelRefusedError(
        ModelRefusalReason.PolicyBlocked,
        getModelPolicyRejectionMessage(result.slot)
      );
    }

    const overrides: Partial<
      Pick<SessionSettings, 'modelId' | 'specModeModelId'>
    > = {};
    for (const { slot, requested } of requests) {
      const modelId = result.models[slot];
      if (modelId === undefined) continue;
      // Keep caller-supplied custom: IDs verbatim (matching
      // resolveRequestedModelId) so downstream matching on legacy positional
      // IDs (e.g. script_tool_models) and #26998 create-time notices stay intact.
      const value = isCustomModelID(requested.trim())
        ? requested.trim()
        : modelId;
      if (slot === 'model') {
        overrides.modelId = value;
      } else {
        overrides.specModeModelId = value;
      }
    }
    return {
      models: overrides,
      orgPolicyAsk: orgPolicyLoaded ? OrgPolicyAsk.Asked : OrgPolicyAsk.Owed,
    };
  }

  /** Create a new session. Emits a `cli.create_session` span. */
  async createSession(params: CreateSessionParams = {}): Promise<string> {
    // As for a load: taken before anything about the session changes here,
    // so a create under the id of a session another process hosts is
    // refused with this process still in its own folder and settings.
    const hold = params.sessionId
      ? await holdSessionHost(params.sessionId)
      : undefined;
    try {
      return await this.createAdmittedSession(params);
    } finally {
      hold?.release();
    }
  }

  private async createAdmittedSession(
    params: CreateSessionParams
  ): Promise<string> {
    const resolvedParams: CreateSessionParams = params.preserveSessionSettings
      ? {
          ...params,
          initialSettings: {
            ...this.getPreservableSettings(),
            ...params.initialSettings,
          },
        }
      : params;
    const runtimeOrigin = SessionController.deriveSessionOriginFromRuntime(
      resolvedParams.sessionOriginHint
    );
    getSessionService().setCurrentSessionOrigin(runtimeOrigin ?? undefined);
    // Source attribution is telemetry-only. Runtime origin also controls prompts,
    // caching and resume behavior; keep its established hint/runtime semantics.
    const telemetryOrigin =
      resolvedParams.sessionOriginHint ??
      (isMeaningfulSessionSource(resolvedParams.sessionSource)
        ? deriveSessionAttributionFromPlatform(
            resolvedParams.sessionSource?.platform
          ).sessionOrigin
        : runtimeOrigin);
    const sessionKind = classifySessionKind(resolvedParams);
    return OtelTracing.trace(
      SpanName.CLI_CREATE_SESSION,
      async (span) => {
        const sessionId = await this._createSessionImpl(resolvedParams);
        span.setAttributes(
          getFactoryCreateSessionSpanAttributes({
            ...resolvedParams,
            sessionId,
            sessionOrigin: telemetryOrigin ?? undefined,
            sessionKind,
          })
        );
        Metrics.addToCounter(Metric.SESSION_LINEAGE_SPAN_COUNT, 1, {
          clientSurface: telemetryOrigin ?? 'child',
          source: 'cli',
        });
        return sessionId;
      },
      {
        attributes: {
          // factory.client.surface lives on the resource, not per-span.
          ...getFactorySessionAttributionAttributes({
            ...resolvedParams,
            sessionOrigin: telemetryOrigin ?? undefined,
            sessionKind,
          }),
        },
      }
    );
  }

  /**
   * Snapshot of the current session's live model + autonomy selection (plus
   * the reasoning/interaction/spec-mode fields coupled to them), used to
   * carry that selection into a new session instead of resetting to the
   * account/session defaults.
   */
  private getPreservableSettings(): CreateSessionSettings {
    const current = this.getSettings();
    const sessionService = getSessionService();
    // Mission interactionMode is coupled to orchestrator session metadata
    // (decompSessionType / mission linkage) that the plain session created by
    // /clear won't have. Drop it so the new session falls back to a normal
    // interaction mode instead of a Mission-looking state with no backing
    // mission; the rest of the selection is still safe to carry over.
    const preserveInteractionMode =
      current.interactionMode !== DroidInteractionMode.Mission;
    return {
      modelId: current.modelId,
      reasoningEffort: sessionService.getSavedReasoningEffort() ?? null,
      ...(preserveInteractionMode
        ? { interactionMode: current.interactionMode }
        : {}),
      autonomyLevel: current.autonomyLevel,
      specModeModelId: current.specModeModelId,
      specModeReasoningEffort:
        sessionService.getSavedSpecModeReasoningEffort() ?? null,
      systemPrompt: current.systemPrompt,
      subagentsInheritSystemPrompt: current.subagentsInheritSystemPrompt,
    };
  }

  /**
   * Returns the factory.session.origin value for the current CLI mode,
   * or null for spawned droid children (their parent is the authoritative
   * origin). Subagent children (detected by --calling-session-id) and
   * daemon-spawned workers don't own their provenance.
   */
  private static deriveSessionOriginFromRuntime(
    sessionOriginHint?: SessionOrigin
  ): SessionOrigin | null {
    if (sessionOriginHint) return sessionOriginHint;

    const runtime = getDroidRuntimeService();
    const mode = runtime.getDroidMode();
    const subMode = runtime.getDroidSubMode();
    if (mode === DroidMode.TerminalUI) return SessionOrigin.CliTui;
    if (mode === DroidMode.NonInteractiveCLI) {
      // Subagent/worker children don't own their origin -- the parent does.
      if (process.argv.includes('--calling-session-id')) return null;
      return SessionOrigin.CliExec;
    }
    if (mode === DroidMode.InteractiveCLI && subMode === DroidSubMode.ACP) {
      return SessionOrigin.CliAcp;
    }
    return null;
  }

  private resolveRequestedSessionCwd(requestedCwd: string): string {
    try {
      return resolveWorkingDirectoryPath(requestedCwd);
    } catch (resolveError) {
      throw new InvalidSessionCwdError(
        requestedCwd,
        resolveError instanceof Error
          ? resolveError.message
          : String(resolveError),
        { cause: resolveError }
      );
    }
  }

  private async _createSessionImpl(
    params: CreateSessionParams = {}
  ): Promise<string> {
    const sessionService = getSessionService();

    // Re-anchor directory-scoped settings only when the session changes cwd.
    // Same-directory sessions can reuse bootstrap's policy/discovery caches.
    const recordJsonRpcMetrics = shouldRecordJsonRpcInitMetrics();
    let sessionCwd: string | undefined;
    if (params.cwd) {
      const cwdSettingsRefreshStart = performance.now();
      let cwdSettingsRefreshOutcome = 'success';
      const requestedCwd = params.cwd;
      try {
        const resolvedCwd = this.resolveRequestedSessionCwd(requestedCwd);
        sessionCwd = resolvedCwd;
        let cwdChanged: boolean;
        try {
          cwdChanged = await enterWorkingDirectory(resolvedCwd);
        } catch (chdirError) {
          if (chdirError instanceof CheckoutRemovalInProgressError) {
            throw chdirError;
          }
          throw new InvalidSessionCwdError(
            requestedCwd,
            `Failed to change working directory: ${
              chdirError instanceof Error
                ? chdirError.message
                : String(chdirError)
            }`,
            { cause: chdirError }
          );
        }
        await prepareSettingsForSession(cwdChanged);
      } catch (error) {
        cwdSettingsRefreshOutcome = 'error';
        throw error;
      } finally {
        if (recordJsonRpcMetrics) {
          recordRuntimeLatency(
            Metric.CLI_JSONRPC_INIT_CWD_SETTINGS_REFRESH_LATENCY,
            cwdSettingsRefreshStart,
            { outcome: cwdSettingsRefreshOutcome }
          );
        }
      }
    } else {
      await prepareSettingsForSession(false);
    }

    // Determine machine connection type based on machineId format
    // FIXME: this is hacky and we should do this further up the stack
    const isComputerSession =
      params.machineId && COMPUTER_ID_REGEX.test(params.machineId);
    const isLocalMachine =
      !params.machineId || params.machineId === LOCAL_MACHINE_ID;
    const machineConnectionType = isLocalMachine
      ? MachineConnectionType.TUI
      : isComputerSession
        ? MachineConnectionType.Computer
        : MachineConnectionType.Workspace;
    const normalizedMissionId =
      params.decompSessionType === DecompSessionType.Orchestrator
        ? (params.decompMissionId ?? params.sessionId)
        : params.decompMissionId;
    const normalizedTags =
      params.decompSessionType !== undefined &&
      normalizedMissionId !== undefined
        ? upsertMissionSessionTag(params.tags, {
            role: params.decompSessionType,
            missionId: normalizedMissionId,
          })
        : params.tags;

    const baseInitialSettings = params.initialSettings
      ? toSessionServiceInitialSettings(params.initialSettings)
      : undefined;
    // Daemon (Hackbot ADR-0003): baked into the session's first settings
    // write with the rest, so they persist and survive a compaction handoff.
    const serviceInitialSettings =
      params.allowedSkills !== undefined ||
      params.droidShieldEnabled !== undefined ||
      params.sandboxProfile !== undefined ||
      params.workstreamProfile !== undefined ||
      params.orchestratorCompactionTokenLimit !== undefined
        ? {
            ...baseInitialSettings,
            ...(params.allowedSkills !== undefined && {
              allowedSkills: params.allowedSkills,
            }),
            ...(params.droidShieldEnabled !== undefined && {
              droidShieldEnabled: params.droidShieldEnabled,
            }),
            ...(params.sandboxProfile !== undefined && {
              sandboxProfile: params.sandboxProfile,
              ...(params.hbCapToken !== undefined && {
                hbCapToken: params.hbCapToken,
              }),
              ...(params.hbSandbox !== undefined && {
                hbSandbox: params.hbSandbox,
              }),
              ...(params.hbStopHook !== undefined && {
                hbStopHook: params.hbStopHook,
              }),
              ...(params.hbPreCompactHook !== undefined && {
                hbPreCompactHook: params.hbPreCompactHook,
              }),
            }),
            ...(params.orchestratorCompactionTokenLimit !== undefined && {
              orchestratorCompactionTokenLimit:
                params.orchestratorCompactionTokenLimit,
            }),
            ...(params.workstreamProfile !== undefined && {
              workstreamProfile: params.workstreamProfile,
            }),
          }
        : baseInitialSettings;

    if (params.importedHistory && !params.sessionId) {
      throw new MetaError('Imported history needs a session id');
    }
    const sessionIdBeforeCreate = sessionService.getCurrentSessionId();
    const adoption: { session?: DroidSession } = {};
    const startRows = SessionController.startRowJoiner(params.onStartRow);
    // Until this runs the agent holds the previous session's conversation. A
    // turn queued or in flight keeps the conversation it is running on.
    const onCurrent = (): void => {
      if (this.hasActiveLiveTurn(params.hasActiveLiveTurn)) return;
      SessionController.installConversationHistory({
        messages: [],
        uiRenderCutoffMessageId: null,
      });
      startRows.installed(sessionService.getCurrentSessionId());
      params.onFreshStart?.();
    };
    const sessionPersistStart = performance.now();
    let sessionPersistOutcome = 'success';
    let sessionId: string;
    try {
      sessionId = params.sessionId
        ? await sessionService.createSessionWithId({
            sessionId: params.sessionId,
            cwd: sessionCwd,
            skipRemoteCreation: params.skipRemoteCreation ?? false,
            selectedWorkspaceId: params.workspaceId,
            workspaceSandboxId: isComputerSession
              ? undefined
              : params.machineId,
            computerId: isComputerSession ? params.machineId : undefined,
            machineConnectionType,
            sessionLocation: params.sessionLocation,
            sessionSource: params.sessionSource,
            tags: normalizedTags,
            ...(params.privacyLevel
              ? { privacyLevel: params.privacyLevel }
              : {}),
            parentSessionId: params.parentSessionId,
            startCause: params.startCause,
            callingSessionId: params.callingSessionId,
            callingToolUseId: params.callingToolUseId,
            title: params.title,
            organizationId: params.organizationId,
            enabledToolIds: params.enabledToolIds,
            disabledToolIds: params.disabledToolIds,
            restrictToolIds: params.restrictToolIds,
            initialSettings: serviceInitialSettings,
            orgPolicyAsk: params.orgPolicyAsk,
            runAutonomy: params.runAutonomy,
            skipPermissionsUnsafe: params.skipPermissionsUnsafe,
            autoRejectPermissionRequests:
              params.autoRejectPermissionRequests ?? false,
            ...(params.disableBuiltinSkills !== undefined
              ? { disableBuiltinSkills: params.disableBuiltinSkills }
              : {}),
            importedHistory: params.importedHistory,
            onAdopt: (session) => {
              adoption.session = session;
            },
            onStartRow: startRows.report,
            onCurrent,
          })
        : await sessionService.createNewSession({
            firstUserMessage: params.firstUserMessage,
            parentSessionId: params.parentSessionId,
            startCause: params.startCause,
            callingSessionId: params.callingSessionId,
            callingToolUseId: params.callingToolUseId,
            cwd: sessionCwd,
            tags: normalizedTags,
            title: params.title,
            organizationId: params.organizationId,
            enabledToolIds: params.enabledToolIds,
            disabledToolIds: params.disabledToolIds,
            restrictToolIds: params.restrictToolIds,
            initialSettings: serviceInitialSettings,
            runAutonomy: params.runAutonomy,
            skipPermissionsUnsafe: params.skipPermissionsUnsafe,
            autoRejectPermissionRequests:
              params.autoRejectPermissionRequests ?? false,
            ...(params.disableBuiltinSkills !== undefined
              ? { disableBuiltinSkills: params.disableBuiltinSkills }
              : {}),
            orgPolicyAsk: params.orgPolicyAsk,
            onStartRow: startRows.report,
            onCurrent,
          });
    } catch (error) {
      sessionPersistOutcome = 'error';
      throw error;
    } finally {
      if (recordJsonRpcMetrics) {
        recordRuntimeLatency(
          Metric.CLI_JSONRPC_INIT_SESSION_PERSIST_LATENCY,
          sessionPersistStart,
          { outcome: sessionPersistOutcome }
        );
      }
    }

    if (sessionCwd) installPluginsAndReconcileMcp(sessionCwd);

    // Every initialSettings field is already baked into the synchronous write
    // above, and createSessionWithId has migrated any model the org policy
    // blocks (or an unselectable Auto Model) to an allowed one. Re-applying
    // the raw client-supplied settings here would push the original model
    // back through the strict setModel and fail the whole create.

    const missionSettingsSessionId = normalizedMissionId ?? sessionId;
    sessionService.setMissionSettings(
      await sessionService.upgradeLegacyMissionModelSettings(
        (await getMissionFileService(
          missionSettingsSessionId
        ).readModelSettings()) ?? undefined
      ),
      missionSettingsSessionId
    );

    if (adoption.session || params.importedHistory) {
      await this.loadCreatedConversation({
        sessionId,
        sessionIdBeforeCreate,
        adopted: adoption.session,
        runtimeTurnSignal: params.hasActiveLiveTurn,
        onInstalled: () => startRows.installed(sessionId),
      });
    }

    startDeadScriptRunReap();
    logInfo('[SessionController] Session created', { sessionId });
    agentEventBus.emit(AgentEvent.SessionCreated, { sessionId });

    return sessionId;
  }

  /**
   * Gives a created session's agent the conversation its transcript holds:
   * an adopted session's, as the load that adopted it read it, or imported
   * history, read back the way a load reads a transcript.
   */
  private async loadCreatedConversation({
    sessionId,
    sessionIdBeforeCreate,
    adopted,
    runtimeTurnSignal,
    onInstalled,
  }: {
    sessionId: string;
    sessionIdBeforeCreate: string | null;
    adopted: DroidSession | undefined;
    runtimeTurnSignal: (() => boolean) | undefined;
    onInstalled: () => void;
  }): Promise<void> {
    const sessionService = getSessionService();
    const saved = adopted
      ? {
          messages: adopted.messages,
          uiRenderCutoffMessageId: adopted.uiRenderCutoffMessageId ?? null,
        }
      : await sessionService.readCurrentSessionConversation();
    const installedSaved = SessionController.restoreSavedConversation({
      sessionId,
      sessionIdBeforeRead: sessionIdBeforeCreate,
      saved,
      hasActiveLiveTurn: () => this.hasActiveLiveTurn(runtimeTurnSignal),
    });
    onInstalled();
    if (!installedSaved) return;
    await SessionController.serializeOnProviderMismatch({
      sessionId,
      messages: saved.messages,
      // An adopted session's saved lock names its provider, as on a load.
      // Imported history arrives without its source session's settings.
      sourceProvider: adopted
        ? sessionService.getLockedModelProvider()
        : SessionController.importedHistoryProvider(saved.messages),
    });
  }

  /**
   * The provider of imported history's last writer. An unknown id resolves
   * to the default model's config, whose provider says nothing about who
   * wrote the history.
   */
  private static importedHistoryProvider(
    messages: FactoryDroidMessage[]
  ): ModelProvider | 'unknown' | null {
    const sourceModelId = findHistoryWriter(messages, undefined);
    if (sourceModelId === undefined) return null;
    const sourceConfig = getTuiModelConfig(sourceModelId);
    return sourceConfig.isUnknownFallback
      ? 'unknown'
      : sourceConfig.modelProvider;
  }

  /**
   * Makes a conversation read from `sessionId`'s transcript the agent's,
   * unless the live conversation must win. The read and the awaits around it
   * can race a turn that starts on this session (e.g. a child-session
   * hydration load arriving while the worker's first user message is still
   * queued). When this process already ran `sessionId` before the read and
   * its live conversation now has content or a turn, replacing it would wipe
   * an in-flight turn's context (AC-597), so the live state is kept.
   * `hasActiveLiveTurn` is the controller's whole check, its working state
   * included. Synchronous, so nothing awaits between that check and the
   * install, or between it and a caller's read of the live state it kept.
   *
   * `sessionIdBeforeRead` is the session current before the read: the read
   * flips the current session to `sessionId`, so without it a genuine switch
   * A -> B would keep A's live conversation as B's.
   *
   * @returns Whether the saved conversation was installed.
   */
  private static restoreSavedConversation({
    sessionId,
    sessionIdBeforeRead,
    saved,
    hasActiveLiveTurn,
  }: {
    sessionId: string;
    sessionIdBeforeRead: string | null;
    saved: {
      messages: FactoryDroidMessage[];
      uiRenderCutoffMessageId: string | null;
    };
    hasActiveLiveTurn: () => boolean;
  }): boolean {
    const liveMessages = getConversationStateManager().getAllMessages();
    if (
      sessionIdBeforeRead === sessionId &&
      getSessionService().getCurrentSessionId() === sessionId &&
      (liveMessages.length > 0 || hasActiveLiveTurn())
    ) {
      logWarn(
        '[SessionController] Live conversation appeared during session load; keeping live state',
        {
          sessionId,
          count: liveMessages.length,
          totalMessages: saved.messages.length,
        }
      );
      return false;
    }
    // Empty snapshots (including handoff successors) replace history too.
    SessionController.installConversationHistory({
      messages: saved.messages,
      uiRenderCutoffMessageId: saved.uiRenderCutoffMessageId,
    });
    return true;
  }

  /**
   * Keeps the rows a session's start writes to its transcript, in the shape
   * the transcript stores them, for the conversation the session's entry
   * installs: they join it at the install, and a row reported later joins
   * as it is reported while that session is current.
   */
  private static startRowJoiner(forward?: (row: FactoryDroidMessage) => void) {
    const rows: FactoryDroidMessage[] = [];
    let installedFor: string | null = null;
    const join = () => getConversationStateManager().mergeTranscriptRows(rows);
    return {
      report: (row: FactoryDroidMessage) => {
        forward?.(row);
        rows.push(SessionController.asStoredRow(row));
        if (
          installedFor !== null &&
          getSessionService().getCurrentSessionId() === installedFor
        ) {
          join();
        }
      },
      // Whatever session is current: the conversation just installed is
      // this session's.
      installed: (sessionId: string | null) => {
        installedFor = sessionId;
        join();
      },
    };
  }

  /**
   * A reported row in the shape its transcript line stores and a read
   * returns: a notice is reported as `role: system` and stored as
   * `role: user`. The time fields stay the reported row's; a read returns
   * the line's stamp, which can trail a notice's `createdAt`.
   */
  private static asStoredRow(row: FactoryDroidMessage): FactoryDroidMessage {
    return convertMessageEventToFactoryDroidMessage({
      type: 'message',
      id: row.id,
      timestamp: new Date(row.createdAt).toISOString(),
      ...(row.parentId !== ROOT_MESSAGE_ID && { parentId: row.parentId }),
      ...(row.seq !== undefined && { seq: row.seq }),
      message: convertFactoryDroidMessageToLocallyPersistedMessage(row),
    });
  }

  /**
   * Replaces the agent's conversation with a restored transcript, keeping
   * its display boundary.
   */
  private static installConversationHistory({
    messages,
    uiRenderCutoffMessageId,
  }: {
    messages: FactoryDroidMessage[];
    uiRenderCutoffMessageId: string | null;
  }): void {
    const conversationStateManager = getConversationStateManager();
    conversationStateManager.loadConversationHistory(messages);
    conversationStateManager.setUiRenderCutoff(uiRenderCutoffMessageId);
  }

  /**
   * Serializes a conversation another provider wrote, unless it already ends
   * at a summary, so the current model never receives that provider's
   * thinking signatures, then locks the session to the current provider.
   */
  private static async serializeOnProviderMismatch({
    sessionId,
    messages,
    sourceProvider,
  }: {
    sessionId: string;
    messages: FactoryDroidMessage[];
    sourceProvider: ModelProvider | 'unknown' | null;
  }): Promise<void> {
    const sessionService = getSessionService();
    try {
      const currentModelId = sessionService.getActiveModel();
      // Use getTuiModelConfig().modelProvider to match the provider source
      // used when the lock was set (ensureProviderLocks uses config.provider,
      // not apiModelProvider). getModelProvider() returns apiModelProvider
      // which differs for Factory models routed via other wire formats
      // (e.g. MiniMax M2.5 locks as FACTORY but getModelProvider returns ANTHROPIC).
      const currentProvider = getTuiModelConfig(currentModelId).modelProvider;
      if (
        messages.length === 0 ||
        !sourceProvider ||
        currentProvider === sourceProvider
      ) {
        return;
      }
      const toolExecutionMode =
        resolveDestinationToolExecutionMode(currentModelId);
      if (
        isAnchoredAtLastMessage(
          await getLatestSummaryMetaFromSession(sessionService, sessionId),
          messages,
          toolExecutionMode
        )
      ) {
        return;
      }
      logInfo(
        '[SessionController] Provider mismatch on session load, serializing',
        {
          modelProvider: currentProvider,
          source: sourceProvider,
          count: messages.length,
        }
      );
      await serializeAndPersistForProviderSwitch(sessionService, {
        sessionId,
        messages,
        destinationModelId: currentModelId,
        toolExecutionMode,
      });
      // The lock is the current session's setting, and a load of another
      // session may have made that one current while this serialized.
      if (sessionService.getCurrentSessionId() === sessionId) {
        sessionService.updateLockedModelProvider(currentProvider);
      }
    } catch (error) {
      logException(
        error,
        '[SessionController] Failed to serialize on session load provider mismatch'
      );
    }
  }

  /**
   * Load an existing session
   */
  async loadSession(params: LoadSessionParams): Promise<LoadedSessionResult> {
    if (params.remoteSnapshot) {
      return this.loadRemoteSession(params.sessionId, params.remoteSnapshot);
    }
    // Before anything about the session changes here, so a session another
    // process hosts is refused with the current one untouched. The session
    // service takes its own hold as the session becomes the active one.
    const hold = params.displayOnly
      ? undefined
      : await holdSessionHost(params.sessionId);
    try {
      const folder =
        params.cwd === undefined &&
        getSessionService().getCurrentSessionId() === params.sessionId
          ? undefined
          : await SessionController.holdSessionFolder(
              params.sessionId,
              params.cwd
            );
      try {
        return await this.loadLocalSession(params, folder?.directory);
      } finally {
        // Entering the folder took the agent's own claim on it.
        folder?.hold.release();
      }
    } finally {
      hold?.release();
    }
  }

  /**
   * Holds the folder a load of `sessionId` will enter, the requested `cwd`
   * or else the saved one, before anything about the session changes, so a
   * checkout being removed refuses the load while the current session is
   * still the one in use. A folder that cannot be held for any other reason
   * leaves the session in the current folder.
   */
  private static async holdSessionFolder(
    sessionId: string,
    cwd: string | undefined
  ): Promise<{ directory: string; hold: CheckoutHold } | undefined> {
    try {
      const folder =
        cwd ??
        (await getSessionService().getSessionWorkingDirectory(sessionId));
      if (!folder) return undefined;
      const directory = path.resolve(expandTilde(folder));
      return { directory, hold: await claimCheckout(directory) };
    } catch (error) {
      if (!(error instanceof CheckoutRemovalInProgressError)) {
        logException(
          error,
          '[SessionController] Failed to hold the session folder on load'
        );
        return undefined;
      }
      throw error;
    }
  }

  private async loadLocalSession(
    params: LoadSessionParams,
    folder: string | undefined
  ): Promise<LoadedSessionResult> {
    const sessionService = getSessionService();
    const origin =
      SessionController.deriveSessionOriginFromRuntime(
        params.sessionOriginHint
      ) ?? undefined;
    sessionService.setCurrentSessionOrigin(origin);
    let scriptRecovery: Awaited<
      ReturnType<typeof prepareScriptSessionRecovery>
    > = { repairedMessages: [], sessionLoaded: () => {} };
    try {
      if (!params.displayOnly) {
        startDeadScriptRunReap();
        scriptRecovery = await prepareScriptSessionRecovery(params.sessionId);
      }
    } catch (error) {
      logException(
        error,
        '[SessionController] Failed to reconcile persisted Script runs',
        { sessionId: params.sessionId }
      );
    }
    const conversationStateManager = getConversationStateManager();
    const previouslyLoadedSessionId = sessionService.getCurrentSessionId();
    let liveMessages = conversationStateManager.getAllMessages();
    const hasActiveLiveTurn = (): boolean =>
      this.hasActiveLiveTurn(params.hasActiveLiveTurn);
    const isActiveSessionSnapshot =
      sessionService.getCurrentSessionId() === params.sessionId &&
      (liveMessages.length > 0 || hasActiveLiveTurn());

    if (isActiveSessionSnapshot && scriptRecovery.repairedMessages.length > 0) {
      conversationStateManager.mergeScriptTranscriptMessages(
        scriptRecovery.repairedMessages
      );
      liveMessages = conversationStateManager.getAllMessages();
    }

    let messages: FactoryDroidMessage[];
    let title: string | undefined;
    let hostId: string | undefined;
    let callingSessionId: string | undefined;
    let callingToolUseId: string | undefined;
    let decompSessionType: DecompSessionType | undefined;
    let decompMissionId: string | undefined;
    let tokenUsage: TokenUsage | undefined;
    let updatedAt: number | undefined;
    let uiRenderCutoffMessageId: string | null | undefined;
    let sessionStart: SessionStartHookParams | undefined;
    const startRows = SessionController.startRowJoiner();

    if (isActiveSessionSnapshot) {
      // Reloading the already-active session: never stop auto-rejecting a
      // session that opted in (no approver). The first auto-reject setting
      // latches for the session's lifetime in this process.
      sessionService.setAutoRejectPermissionRequests(
        sessionService.autoRejectPermissionRequests() ||
          (params.autoRejectPermissionRequests ?? false)
      );
      sessionService.setDisableBuiltinSkills(
        sessionService.areBuiltinSkillsDisabled() ||
          (params.disableBuiltinSkills ?? false)
      );
      messages = cloneLiveSessionMessages(liveMessages);
      title = sessionService.getSessionTitle(params.sessionId) ?? undefined;
      hostId = sessionService.getCurrentSessionHostId();
      callingSessionId = sessionService.getCallingSessionId(params.sessionId);
      callingToolUseId = sessionService.getCallingToolUseId(params.sessionId);
      decompSessionType = currentDecompSessionType();
      decompMissionId = sessionService.getDecompMissionId();
      tokenUsage = sessionService.getTokenUsage();
      uiRenderCutoffMessageId = conversationStateManager.getUiRenderCutoff();

      logInfo('[SessionController] Returning live active session snapshot', {
        sessionId: params.sessionId,
        count: messages.length,
      });
    } else {
      if (
        sessionService.getCurrentSessionId() === params.sessionId &&
        liveMessages.length === 0
      ) {
        logWarn(
          '[SessionController] Current session has no live conversation history; loading from disk',
          {
            sessionId: params.sessionId,
          }
        );
      }

      const loadOptions = {
        displayOnly: params.displayOnly,
        autoRejectPermissionRequests:
          params.autoRejectPermissionRequests ?? false,
        ...(params.disableBuiltinSkills !== undefined
          ? { disableBuiltinSkills: params.disableBuiltinSkills }
          : {}),
        ...(params.loadAllMessages !== undefined
          ? { loadAllMessages: params.loadAllMessages }
          : {}),
        ...(params.sessionSource !== undefined
          ? { sessionSource: params.sessionSource }
          : {}),
        ...(params.sessionLocation !== undefined
          ? { sessionLocation: params.sessionLocation }
          : {}),
      };
      const session = await OtelTracing.traceSessionLoadPhase(
        SessionLoadPhase.Transcript,
        () => sessionService.loadSession(params.sessionId, loadOptions)
      );
      if (params.runAutonomy) {
        sessionService.setRunAutonomy(params.runAutonomy);
      }
      // A droid opened from the Droids view already ran its SessionStart
      // hooks in its daemon worker.
      sessionStart = params.displayOnly ? undefined : session.sessionStart;

      // Test-only fault injection: hold the already-read snapshot for a fixed
      // window so e2e tests can deterministically interleave a full turn
      // between the disk read and the write-time recheck below. The natural
      // window is sub-millisecond, which makes the AC-597 clobber untestable
      // end-to-end without this seam (same pattern as
      // FACTORY_MCP_BLOCKING_LOAD_TIMEOUT_MS). Unset in production: no-op.
      const snapshotHoldMs = Number(process.env.FACTORY_SESSION_LOAD_HOLD_MS);
      if (Number.isFinite(snapshotHoldMs) && snapshotHoldMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, snapshotHoldMs);
        });
      }

      messages = session.messages;
      title = session.title;
      hostId = session.hostId;
      callingSessionId = session.callingSessionId;
      callingToolUseId = session.callingToolUseId;
      decompSessionType = session.decompSessionType;
      decompMissionId = session.decompMissionId;
      tokenUsage = session.tokenUsage;
      updatedAt = session.updatedAt;
      uiRenderCutoffMessageId = session.uiRenderCutoffMessageId;

      // If the session was using a fast variant whose feature flag is now
      // disabled, downgrade to the base model so the user doesn't resume
      // into a gated model they no longer have access to.
      const loadedModel = sessionService.getModel();
      const baseVariant = getBaseVariant(loadedModel);
      if (
        !params.displayOnly &&
        baseVariant &&
        !(await isModelFeatureFlagEnabled(loadedModel))
      ) {
        sessionService.setModel(baseVariant);
        logModelTransition({
          sessionId: params.sessionId,
          source: ModelTransitionSource.PolicyInvalidation,
          detail: ModelTransitionDetail.FeatureFlagDowngrade,
          previousModelId: loadedModel,
          targetModelId: baseVariant,
          slot: ModelTransitionSlot.Main,
        });
      }
    }

    // Preserve warm directory-scoped settings when switching sessions in place.
    // A different cwd still needs fresh policy and project discovery. A
    // persisted cwd that can no longer be entered leaves the session in the
    // current directory, whose settings are prepared all the same.
    const { cwdChanged, enteredCwd: enteredFolder } =
      await OtelTracing.traceSessionLoadPhase(SessionLoadPhase.Settings, () =>
        enterSessionCwd(params.sessionId, folder)
      );
    // This process already runs a session it reloads without a folder, so its
    // live folder is the session's folder. The transcript can lag a move that
    // finished during the read above, because the move records its cwd last.
    const enteredCwd =
      folder === undefined && previouslyLoadedSessionId === params.sessionId
        ? getAgentWorkingDirectory()
        : enteredFolder;
    let settingsPrepared = false;
    try {
      await OtelTracing.traceSessionLoadPhase(SessionLoadPhase.Settings, () =>
        prepareSettingsForSession(cwdChanged)
      );
      settingsPrepared = true;
      if (enteredCwd && params.cwd !== undefined) {
        sessionService.updateSessionLastCwd(enteredCwd);
      }
    } finally {
      // Also when the preparation failed: a later load answered from the
      // live conversation starts nothing. Except in a directory this load
      // entered: a failed preparation there does not establish that the
      // hooks the settings service holds belong to it, and a start the
      // session's creation left pending stays in its settings file.
      if (sessionStart && (settingsPrepared || !cwdChanged)) {
        await OtelTracing.traceSessionLoadPhase(
          SessionLoadPhase.SessionStartHooks,
          () =>
            sessionService.executeSessionStartHooks(
              sessionStart,
              startRows.report
            )
        );
      }
    }
    // After SessionStart, so a server this pass adds sees the variables
    // those hooks export. The directory's configured servers are started by
    // the settings prepared above, which do not wait for the hooks.
    if (enteredCwd && !params.displayOnly) {
      installPluginsAndReconcileMcp(enteredCwd);
    }

    const missionSessionId =
      decompSessionType === DecompSessionType.Orchestrator
        ? (decompMissionId ?? params.sessionId)
        : decompMissionId;
    // A side chat loads main's mission to read it; main owns its upkeep.
    const isSideChat = isSideChatSession(
      sessionService.getCurrentSessionTags()
    );
    if (missionSessionId && !isSideChat) {
      try {
        await getMissionFileService(
          missionSessionId
        ).ensureCanonicalArtifactLayout();
      } catch (error) {
        logException(
          error,
          '[SessionController] Failed to hydrate legacy mission artifacts'
        );
      }
    }

    // Load mission state for orchestrator sessions
    let missionSnapshot: MissionSnapshot | null = null;
    if (decompSessionType === DecompSessionType.Orchestrator) {
      const orchestratorMissionSessionId = missionSessionId ?? params.sessionId;
      const missionFileService = getMissionFileService(
        orchestratorMissionSessionId
      );
      let missionResult = await OtelTracing.traceSessionLoadPhase(
        SessionLoadPhase.MissionState,
        () => loadMissionStateWithDetails(orchestratorMissionSessionId)
      );
      missionSnapshot = missionResult.success ? missionResult.data : null;

      const missionStateLooksActive =
        missionSnapshot?.state === MissionState.Running ||
        missionSnapshot?.state === MissionState.Initializing ||
        missionSnapshot?.state === MissionState.OrchestratorTurn;
      const shouldReconcileStaleMissionState =
        !isSideChat &&
        previouslyLoadedSessionId !== params.sessionId &&
        missionStateLooksActive &&
        !isMissionRunnerActive(orchestratorMissionSessionId);

      if (shouldReconcileStaleMissionState) {
        const reconciled = await reconcileMissionStateAfterSessionLoad(
          orchestratorMissionSessionId
        );

        if (reconciled) {
          missionResult = await OtelTracing.traceSessionLoadPhase(
            SessionLoadPhase.MissionState,
            () => loadMissionStateWithDetails(orchestratorMissionSessionId)
          );
          missionSnapshot = missionResult.success ? missionResult.data : null;
        }
      }
      if (missionResult.success && !isSideChat) {
        missionFileService.syncMissionMetadataToCloud();
      }
    }

    const missionSettingsSessionId = decompMissionId ?? params.sessionId;
    sessionService.setMissionSettings(
      await sessionService.upgradeLegacyMissionModelSettings(
        (await getMissionFileService(
          missionSettingsSessionId
        ).readModelSettings()) ?? undefined
      ),
      missionSettingsSessionId
    );

    // Write-time recheck of the entry-time snapshot decision.
    let installedSaved = false;
    if (!isActiveSessionSnapshot) {
      installedSaved = SessionController.restoreSavedConversation({
        sessionId: params.sessionId,
        sessionIdBeforeRead: previouslyLoadedSessionId,
        saved: {
          messages,
          uiRenderCutoffMessageId: uiRenderCutoffMessageId ?? null,
        },
        hasActiveLiveTurn,
      });
      startRows.installed(params.sessionId);
      if (!installedSaved) {
        messages = cloneLiveSessionMessages(
          conversationStateManager.getAllMessages()
        );
        uiRenderCutoffMessageId = conversationStateManager.getUiRenderCutoff();
      }
    }

    const result: LoadedSessionResult = {
      sessionId: params.sessionId,
      cwd: enteredCwd,
      hostId,
      settings: this.getSettings(),
      messages,
      title,
      callingSessionId,
      callingToolUseId,
      decompSessionType,
      decompMissionId,
      missionSnapshot,
      tokenUsage,
      ...reportedTokenUsage(tokenUsage),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      uiRenderCutoffMessageId,
    };

    // Check if the current model's provider differs from the session's provider lock.
    // If so, serialize the conversation to avoid cross-provider thinking signature errors.
    // This handles the case where a user resumes a session after switching their default model.
    // Skipped when live state superseded the snapshot: the session is mid-turn
    // on the current provider and the in-loop provider-switch path owns that case.
    if (!params.displayOnly && installedSaved) {
      await SessionController.serializeOnProviderMismatch({
        sessionId: params.sessionId,
        messages: result.messages,
        sourceProvider: sessionService.getLockedModelProvider(),
      });
    }

    if (!params.displayOnly) {
      SessionController.retryHistoricalSessionTitleOnLoad({
        sessionId: params.sessionId,
        title,
        messages: result.messages,
      });
    }

    logInfo('[SessionController] Session loaded', {
      sessionId: params.sessionId,
      count: result.messages.length,
      hasState: !!missionSnapshot,
      truncated: sessionService.isHistoryTruncatedAtCompaction(),
    });
    agentEventBus.emit(AgentEvent.SessionLoaded, result);

    scriptRecovery.sessionLoaded();

    return result;
  }

  /**
   * Shows a fresh snapshot of the remote droid on screen, as after its
   * machine reconnects. Changes nothing and returns null once another
   * session is on screen or `stillWanted` returns false.
   */
  reloadRemoteSession(
    sessionId: string,
    snapshot: LoadSessionResult,
    stillWanted: () => boolean
  ): LoadedSessionResult | null {
    if (getSessionService().getCurrentSessionId() !== sessionId) return null;
    if (!stillWanted()) return null;
    return this.loadRemoteSession(sessionId, snapshot);
  }

  /**
   * Shows a droid another machine's daemon runs. Its working directory,
   * settings files and mission files are on that machine, so none of the
   * local load steps apply.
   */
  private loadRemoteSession(
    sessionId: string,
    snapshot: LoadSessionResult
  ): LoadedSessionResult {
    const sessionService = getSessionService();
    const view = sessionService.adoptRemoteSession(sessionId, snapshot);
    const lastCall = toLoadedLastCallUsage(sessionService);
    const conversationStateManager = getConversationStateManager();
    conversationStateManager.loadConversationHistory(view.messages);
    conversationStateManager.setUiRenderCutoff(null);
    const result: LoadedSessionResult = {
      sessionId,
      cwd: view.cwd,
      hostId: view.hostId,
      settings: this.getSettings(),
      messages: view.messages,
      title: view.title || undefined,
      callingSessionId: view.callingSessionId,
      callingToolUseId: view.callingToolUseId,
      decompSessionType: view.decompSessionType,
      decompMissionId: view.decompMissionId,
      tokenUsage: view.tokenUsage,
      inclusiveTokenUsage: snapshot.inclusiveTokenUsage,
      lastCallTokenUsage: lastCall.lastCallTokenUsage,
      // The remote daemon already hid counts this viewer may not see, which
      // leaves nothing here to size its ratio from.
      contextUsageRatio:
        lastCall.contextUsageRatio ?? snapshot.contextUsageRatio,
      ...(view.updatedAt !== undefined ? { updatedAt: view.updatedAt } : {}),
    };
    logInfo('[SessionController] Remote session loaded', {
      sessionId,
      count: result.messages.length,
    });
    agentEventBus.emit(AgentEvent.SessionLoaded, result);
    return result;
  }

  /**
   * Set the model and optionally reasoning effort.
   * Updates session runtime only — does not modify global user defaults.
   */

  setModel(modelId: string, reasoningEffort?: ReasoningEffort): void {
    const sessionService = getSessionService();
    const previousModelId = sessionService.getDisplayModel();
    if (reasoningEffort !== undefined) {
      sessionService.setModel(modelId, reasoningEffort);
    } else {
      sessionService.setModel(modelId);
    }
    // All user-driven switches (TUI picker, slash command, ACP) funnel here;
    // programmatic switches log at their own call sites with their cause.
    logModelTransition({
      sessionId: sessionService.getCurrentSessionId() ?? undefined,
      source: ModelTransitionSource.Manual,
      previousModelId,
      targetModelId: modelId,
      slot: ModelTransitionSlot.Main,
    });
  }

  /**
   * Set reasoning effort only
   */

  setReasoningEffort(reasoningEffort: ReasoningEffort): void {
    getSessionService().setReasoningEffort(reasoningEffort);
  }

  /**
   * Set autonomy mode
   * @deprecated Use setInteractionMode() and setAutonomyLevel() instead.
   */
  setAutonomyMode(mode: AutonomyMode): void {
    getSessionService().setAutonomyMode(mode);
  }

  /**
   * Set interaction mode (Auto/Spec) while preserving autonomy level.
   */
  setInteractionMode(mode: DroidInteractionMode): void {
    getSessionService().setInteractionMode(mode);
  }

  /**
   * Set autonomy level (Off/Low/Medium/High) while preserving interaction mode.
   */
  setAutonomyLevel(
    level: AutonomyLevel,
    {
      changeNotice,
    }: {
      /**
       * Persists a notice that the level changed. Only the authoritative
       * settings path passes this, and only for a shared-session member's
       * change: the level decides what the agent does without asking, for
       * every member of the session. The caller loads `lng`, the saved
       * locale, so nothing awaits between the change and its notice.
       */
      changeNotice?: { changedBy?: string; lng: string };
    } = {}
  ): void {
    const sessionService = getSessionService();
    const previousLevel = sessionService.getAutonomyLevel();
    sessionService.setAutonomyLevel(level);
    // The organization's maximum can lower the level that was asked for.
    const appliedLevel = sessionService.getAutonomyLevel();
    const conversationStateManager = getConversationStateManager();
    if (
      !changeNotice ||
      appliedLevel === previousLevel ||
      conversationStateManager.isConversationEmpty()
    ) {
      return;
    }
    const { changedBy, lng } = changeNotice;
    const t = getI18n().t;
    const values = {
      from: t(`common:autonomyLevels.${previousLevel}`, { lng }),
      to: t(`common:autonomyLevels.${appliedLevel}`, { lng }),
    };
    persistSystem(
      (action) => conversationStateManager.updateAction(action),
      changedBy
        ? t('common:autonomyChange.noticeBy', {
            ...values,
            name: changedBy,
            lng,
          })
        : t('common:autonomyChange.notice', { ...values, lng }),
      MessageVisibility.UserOnly,
      { messageId: getSettingChangeNoticeMessageId(generateUUID()) }
    );
  }

  /**
   * Set session tags (used for mission mode, etc.)
   */
  setTags(tags: SessionTag[] | undefined): void {
    getSessionService().setTags(tags);
  }

  patchTags(patch: SessionTagPatch): void {
    getSessionService().patchTags(patch);
  }

  /**
   * Update enabled/disabled tool overrides and emit a settings change event.
   */
  setToolSelectionOverrides(params: {
    enabledToolIds?: string[];
    disabledToolIds?: string[];
    restrictToolIds?: string[];
  }): void {
    getSessionService().setToolSelectionOverrides(params);
    this.emitSettingsChanged({
      ...(params.enabledToolIds !== undefined && {
        enabledToolIds: params.enabledToolIds,
      }),
      ...(params.disabledToolIds !== undefined && {
        disabledToolIds: params.disabledToolIds,
      }),
      ...(params.restrictToolIds !== undefined && {
        restrictToolIds: params.restrictToolIds,
      }),
    });
  }

  /**
   * Set spec mode model and optionally reasoning effort
   */

  setSpecModeModel(modelId: string, reasoningEffort?: ReasoningEffort): void {
    const sessionService = getSessionService();
    const previousModelId = sessionService.getDisplaySpecModeModel();
    sessionService.setSpecModeModel(modelId, reasoningEffort);
    logModelTransition({
      sessionId: sessionService.getCurrentSessionId() ?? undefined,
      source: ModelTransitionSource.Manual,
      previousModelId,
      targetModelId: modelId,
      slot: ModelTransitionSlot.Spec,
    });
    this.emitSettingsChanged({
      specModeModelId: modelId,
      ...(reasoningEffort !== undefined && {
        specModeReasoningEffort: reasoningEffort,
      }),
    });
  }

  /**
   * Clear spec mode model (use same as main)
   */
  clearSpecModeModel(): void {
    getSessionService().clearSpecModeModel();
    this.emitSettingsChanged({});
  }

  // ============================================================================
  // MISSION-SPECIFIC MODEL SETTINGS
  // ============================================================================

  /**
   * Set worker model for the current mission.
   * Updates mission-specific model-settings.json.
   */
  async setMissionWorkerModel(
    model: string,
    effort?: ReasoningEffort
  ): Promise<void> {
    await this.updateMissionSettings(
      effort !== undefined
        ? { workerModel: model, workerReasoningEffort: effort }
        : { workerModel: model }
    );
  }

  /**
   * Set validator model for the current mission.
   * Updates mission-specific model-settings.json.
   */
  async setMissionValidatorModel(
    model: string,
    effort?: ReasoningEffort
  ): Promise<void> {
    await this.updateMissionSettings(
      effort !== undefined
        ? {
            validationWorkerModel: model,
            validationWorkerReasoningEffort: effort,
          }
        : { validationWorkerModel: model }
    );
  }

  /**
   * Set worker reasoning effort for the current mission.
   * Updates mission-specific model-settings.json.
   */
  async setMissionWorkerReasoningEffort(
    effort: ReasoningEffort
  ): Promise<void> {
    await this.updateMissionSettings({
      workerReasoningEffort: effort,
    });
  }

  /**
   * Set validator reasoning effort for the current mission.
   * Updates mission-specific model-settings.json.
   */
  async setMissionValidatorReasoningEffort(
    effort: ReasoningEffort
  ): Promise<void> {
    await this.updateMissionSettings({
      validationWorkerReasoningEffort: effort,
    });
  }

  /**
   * Toggle skip scrutiny for missions (experimental).
   * Updates mission-specific model-settings.json.
   */
  async setMissionSkipScrutiny(skip: boolean): Promise<void> {
    await this.updateMissionSettings({ skipScrutiny: skip });
  }

  /**
   * Toggle skip user testing for missions (experimental).
   * Updates mission-specific model-settings.json.
   */
  async setMissionSkipUserTesting(skip: boolean): Promise<void> {
    await this.updateMissionSettings({ skipUserTesting: skip });
  }

  async updateMissionSettings(
    missionOverrides: MissionModelSettings
  ): Promise<void> {
    const sessionService = getSessionService();
    const missionSessionId =
      sessionService.getDecompMissionId() ?? this.getSessionId() ?? undefined;
    await sessionService.updateMissionSettings(
      missionSessionId,
      missionOverrides
    );
  }

  /**
   * Apply multiple settings at once
   */
  applySettings(settings: Partial<SessionSettings>): void {
    const changesActiveModel =
      settings.modelId !== undefined ||
      settings.interactionMode !== undefined ||
      settings.autonomyMode !== undefined ||
      settings.specModeModelId !== undefined;
    const previousActiveModel = changesActiveModel
      ? getSessionService().getDisplayActiveModel()
      : undefined;

    if (settings.modelId !== undefined) {
      if (settings.reasoningEffort !== undefined) {
        this.setModel(settings.modelId, settings.reasoningEffort);
      } else {
        this.setModel(settings.modelId);
      }
    } else if (settings.reasoningEffort !== undefined) {
      this.setReasoningEffort(settings.reasoningEffort);
    }

    const hasDecoupledAutonomyFields = hasDecoupledInteractionSettings({
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
    });

    if (settings.interactionMode !== undefined) {
      this.setInteractionMode(settings.interactionMode);
    }

    if (settings.autonomyLevel !== undefined) {
      this.setAutonomyLevel(settings.autonomyLevel);
    } else if (
      !hasDecoupledAutonomyFields &&
      settings.autonomyMode !== undefined
    ) {
      this.setAutonomyMode(settings.autonomyMode);
    }

    if (settings.specModeModelId === null) {
      this.clearSpecModeModel();
    } else if (settings.specModeModelId !== undefined) {
      this.setSpecModeModel(
        settings.specModeModelId,
        settings.specModeReasoningEffort ?? undefined
      );
    }

    if (previousActiveModel !== undefined) {
      const sessionService = getSessionService();
      sessionService.syncLockedModelProvider({
        fromModelId: previousActiveModel,
        toModelId: sessionService.getDisplayActiveModel(),
        historySerialized: false,
      });
    }

    if (settings.compactionThresholdCheckEnabled !== undefined) {
      getSessionService().setCompactionThresholdCheckEnabled(
        settings.compactionThresholdCheckEnabled
      );
    }
  }

  // ============================================================================
  // MODEL SWITCHING WITH COMPACTION
  // ============================================================================

  /**
   * Enter Fusion: switch to the preset lead model, at the requested effort or
   * the preset's, the way a user model switch does, then store the
   * selection. Throws when the session cannot use Fusion.
   */
  async applyFusionSelection(
    requestedEffort?: ReasoningEffort
  ): Promise<ModelSwitchResult> {
    const sessionService = getSessionService();
    assertFusionSessionEligible(sessionService);
    const lead = FUSION_PRESET.lead;
    const { modelId } = lead;
    const reasoningEffort = requestedEffort ?? lead.reasoningEffort;
    const current = this.getSettings();
    let compactionPerformed = false;
    if (current.modelId !== modelId) {
      const result = await this.switchModel(modelId, reasoningEffort);
      if (!result.success) return result;
      compactionPerformed = result.compactionPerformed;
    } else if (current.reasoningEffort !== reasoningEffort) {
      this.setReasoningEffort(reasoningEffort);
    }
    sessionService.setFusion(true);
    return { success: true, compactionPerformed };
  }

  /** Leave Fusion and keep the current model. */
  leaveFusion(): void {
    getSessionService().setFusion(false);
  }

  /**
   * Switch model with automatic compaction if needed.
   * This handles provider switches that require conversation serialization.
   */
  async switchModel(
    requestedModelId: string,
    reasoningEffort?: ReasoningEffort,
    {
      changeNotice,
    }: {
      /**
       * Persists a notice that the model changed. Only the authoritative
       * settings path passes this, and only for a shared-session member's
       * change: the TUI switches locally before the daemon accepts, and a
       * refusal there must leave no notice behind.
       */
      changeNotice?: { changedBy?: string };
    } = {}
  ): Promise<ModelSwitchResult> {
    // The worker's i18n starts in English and the transcript stores rendered
    // text, so the notice renders in the saved locale. It loads before the
    // current model and session are read: an await between that read and the
    // commit would let a concurrent switch or session load slip in, and an
    // await after the commit would let a prompt land ahead of the notice.
    const noticeLocale = changeNotice
      ? await loadUserLocale(getSettingsService().getLanguagePreference())
      : undefined;
    // Serialize for the model setModel will commit, not an unselectable router id.
    const modelId = resolveIfFactoryRouterOrFallback(requestedModelId, {
      slotLabel: 'model',
      sessionId: this.getSessionId() ?? undefined,
    });
    const currentSettings = this.getSettings();
    let history: Awaited<ReturnType<typeof this.judgeSwitchHistory>>;
    let compactionPerformed = false;

    try {
      history = await this.judgeSwitchHistory(
        'main',
        currentSettings.modelId,
        modelId
      );
      if (history?.requiresCompaction) {
        compactionPerformed = await this.performCompactionForModelSwitch(
          modelId,
          history.latestSummary
        );
      }
    } catch (error) {
      // The result carries only the text, so the fault is reported here.
      logException(
        error,
        '[SessionController] Model switch serialization failed'
      );
      return {
        success: false,
        compactionPerformed: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to serialize conversation for model switch',
      };
    }
    if (history === undefined) return supersededSwitch();

    if (reasoningEffort !== undefined) {
      this.setModel(modelId, reasoningEffort);
    } else {
      this.setModel(modelId);
    }
    // Follows the main model even while a spec model is active: a lock left
    // on the spec model would make the next load, once spec mode ends,
    // migrate the main model to the spec model's provider.
    getSessionService().syncLockedModelProvider({
      fromModelId: history.lockSource ?? currentSettings.modelId,
      toModelId: modelId,
      historySerialized: history.historySerialized,
    });

    logInfo('[SessionController] Model switched', {
      modelId,
      compactionWasPerformed: compactionPerformed,
    });
    Metrics.addToCounter(Metric.SESSION_MODEL_SWITCH_COUNT, 1, { modelId });
    // Before the first message no request has been sent, so there is no
    // prompt cache to reset and nothing for the notice to warn about.
    if (
      changeNotice &&
      noticeLocale !== undefined &&
      modelId !== currentSettings.modelId &&
      !getConversationStateManager().isConversationEmpty()
    ) {
      this.persistModelChangeNotice(
        modelId,
        changeNotice.changedBy,
        noticeLocale
      );
    }

    return { success: true, compactionPerformed };
  }

  /**
   * Tells everyone in the transcript that the model changed, and by whom when
   * a person changed it: a new model starts without the prompt cache, so the
   * next turn costs more and runs slower for every member of the session.
   */
  private persistModelChangeNotice(
    toModelId: string,
    changedBy: string | undefined,
    lng: string
  ): void {
    const t = getI18n().t;
    const values = { to: getTuiModelDisplayInfo(toModelId).displayName };
    const conversationStateManager = getConversationStateManager();
    persistSystem(
      (action) => conversationStateManager.updateAction(action),
      changedBy
        ? t('common:modelSwitch.changedNoticeBy', {
            ...values,
            name: changedBy,
            lng,
          })
        : t('common:modelSwitch.changedNotice', { ...values, lng }),
      MessageVisibility.UserOnly,
      { messageId: getSettingChangeNoticeMessageId(generateUUID()) }
    );
  }

  /**
   * Switch spec mode model with automatic compaction if needed.
   * Same as switchModel but operates on the spec mode model slot.
   */
  async switchSpecModeModel(
    requestedModelId: string,
    reasoningEffort?: ReasoningEffort
  ): Promise<ModelSwitchResult> {
    const modelId = resolveIfFactoryRouterOrFallback(requestedModelId, {
      slotLabel: 'specModeModel',
      sessionId: this.getSessionId() ?? undefined,
    });
    const sessionService = getSessionService();
    const currentSpecModel = sessionService.getDisplaySpecModeModel();
    const previousActiveModel = sessionService.getDisplayActiveModel();
    let history: Awaited<ReturnType<typeof this.judgeSwitchHistory>>;
    let compactionPerformed = false;

    try {
      history = await this.judgeSwitchHistory(
        'spec',
        currentSpecModel,
        modelId
      );
      if (history?.requiresCompaction) {
        compactionPerformed = await this.performCompactionForModelSwitch(
          modelId,
          history.latestSummary
        );
      }
    } catch (error) {
      logException(
        error,
        '[SessionController] Spec mode model switch serialization failed'
      );
      return {
        success: false,
        compactionPerformed: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to serialize conversation for spec mode model switch',
      };
    }
    if (history === undefined) return supersededSwitch();

    if (reasoningEffort !== undefined) {
      this.setSpecModeModel(modelId, reasoningEffort);
    } else {
      this.setSpecModeModel(modelId);
    }
    // Outside spec mode the next turn still uses the main model.
    sessionService.syncLockedModelProvider({
      fromModelId: history.lockSource ?? previousActiveModel,
      toModelId: sessionService.getDisplayActiveModel(),
      historySerialized: history.historySerialized,
    });

    logInfo('[SessionController] Spec mode model switched', {
      modelId,
      compactionWasPerformed: compactionPerformed,
    });

    return { success: true, compactionPerformed };
  }

  /**
   * Reads the latest summary once for a switch of `slot` from
   * `currentModelId` to `newModelId` and judges the history after it by the
   * model that wrote it: the newest model-visible reply's model, else the
   * configured one (none for Auto Model, whose id says nothing about the
   * history). A writer on another API, or one that no longer resolves,
   * requires compaction, and so does history that would send a text-only
   * target an image. `undefined` when another session became current, or a
   * newer switch of the slot started, while the summary loaded.
   */
  private async judgeSwitchHistory(
    slot: 'main' | 'spec',
    currentModelId: string,
    newModelId: string
  ): Promise<
    | {
        lockSource: string | undefined;
        latestSummary: LastSummaryMeta | undefined;
        requiresCompaction: boolean;
        historySerialized: boolean;
      }
    | undefined
  > {
    const generation = ++this.modelSwitchGenerations[slot];
    const sessionId = this.getSessionId();
    const latestSummary = await getLatestSummaryMetaFromSession(
      getSessionService(),
      sessionId ?? undefined
    );
    if (
      this.getSessionId() !== sessionId ||
      generation !== this.modelSwitchGenerations[slot]
    ) {
      return undefined;
    }
    // Read after the summary, so a prompt that landed meanwhile counts.
    const messages = getConversationStateManager().getAllMessages();
    const replyWriter = findHistoryWriter(messages, latestSummary);
    const writer =
      replyWriter ??
      (isRouterModel(currentModelId) ? undefined : currentModelId);
    // An idle Spec slot leaves the active history alone, and so does a pick
    // of Auto Model: the agent loop judges the history against the Spec model
    // once Spec mode starts, or against the routed model on its next request.
    const requiresCompaction =
      (slot === 'main' || getSessionService().isSpecMode()) &&
      !isRouterModel(newModelId) &&
      ((writer !== undefined &&
        predictModelSwitchEffects(writer, newModelId).requiresCompaction) ||
        hasUnreadableRetainedImages(
          messages,
          latestSummary,
          writer,
          newModelId
        ));
    const lock = getSessionService().getLockedModelProvider();
    return {
      // The lock names the writer's provider until a compatible pick moves
      // it on; after that, the configured model's.
      lockSource:
        writer !== undefined && getTuiModelConfig(writer).modelProvider === lock
          ? writer
          : undefined,
      latestSummary,
      requiresCompaction,
      // No reply after the summary leaves nothing model-specific in view.
      historySerialized:
        requiresCompaction ||
        !messages
          .slice(resolveSummarySuffixStart(messages, latestSummary))
          .some(
            (message) =>
              message.role === MessageRole.Assistant && isSentInRequest(message)
          ),
    };
  }

  /**
   * Serializes the history for a switch to `newModelId` unless a summary
   * already covers it. Returns true if it serialized. The caller re-points the
   * provider lock once the new model is set.
   */
  private async performCompactionForModelSwitch(
    newModelId: string,
    latestSummary: LastSummaryMeta | undefined
  ): Promise<boolean> {
    const sessionId = this.getSessionId();
    if (!sessionId) return false;

    const sessionService = getSessionService();
    // The transcript of a droid on another machine lives there; its daemon
    // serializes for the new provider when update_session_settings switches
    // the model.
    if (sessionService.isViewingRemoteSession()) return false;
    const lastMessage = await sessionService.getLastMessageEvent();
    if (!lastMessage) return false;

    // A summary anchored by id at the last message already covers the
    // history; any other anchor is checked against the request anchor of the
    // whole transcript, which serialization reads too.
    const messages =
      latestSummary?.anchorId && latestSummary.anchorId === lastMessage.id
        ? undefined
        : (await sessionService.getAllMessageEvents()).map(
            convertMessageEventToFactoryDroidMessage
          );
    const toolExecutionMode = resolveDestinationToolExecutionMode(newModelId);
    if (
      !messages ||
      isAnchoredAtLastMessage(latestSummary, messages, toolExecutionMode)
    ) {
      return false;
    }

    await serializeAndPersistForProviderSwitch(sessionService, {
      sessionId,
      messages,
      destinationModelId: newModelId,
      toolExecutionMode,
    });
    return true;
  }

  // ============================================================================
  // MCP OPERATIONS
  // ============================================================================

  /**
   * Toggle an MCP server on/off
   */
  async toggleMcpServer(
    serverName: string,
    enabled: boolean,
    settingsLevel: SettingsLevel
  ): Promise<McpOperationResult> {
    try {
      const mcpService = getMcpService();
      if (enabled) {
        await mcpService.enableServer(serverName, settingsLevel);
      } else {
        await mcpService.disableServer(serverName, settingsLevel);
      }
      logInfo('[SessionController] MCP server toggled', {
        name: serverName,
        isEnabled: enabled,
        state: settingsLevel,
      });
      return { success: true };
    } catch (error) {
      logWarn('[SessionController] MCP server toggle failed', {
        name: serverName,
        isEnabled: enabled,
        state: settingsLevel,
        cause: error,
      });
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : getI18n().t('common:sessionController.failedToggleServer'),
      };
    }
  }

  /**
   * Trigger authentication for an MCP server
   */
  async authenticateMcpServer(serverName: string): Promise<McpOperationResult> {
    try {
      await getMcpService().triggerAuthentication(serverName);
      logInfo('[SessionController] MCP server auth triggered', {
        name: serverName,
      });
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : getI18n().t('common:sessionController.failedAuthenticate'),
      };
    }
  }

  /**
   * Clear authentication for an MCP server
   */
  async clearMcpAuth(serverName: string): Promise<McpOperationResult> {
    try {
      await getMcpService().clearAuthentication(serverName);
      logInfo('[SessionController] MCP server auth cleared', {
        name: serverName,
      });
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : getI18n().t('common:sessionController.failedClearAuth'),
      };
    }
  }

  /**
   * Cancel an in-progress MCP OAuth authentication
   */
  async cancelMcpAuth(serverName: string): Promise<McpOperationResult> {
    try {
      await getMcpService().cancelAuthentication(serverName);
      logInfo('[SessionController] MCP auth cancelled', {
        name: serverName,
      });
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : getI18n().t('common:sessionController.failedCancelAuth'),
      };
    }
  }

  // ============================================================================
  // WORKING STATE
  // ============================================================================

  /**
   * Set the working state
   */
  setWorkingState(
    state: DroidWorkingState,
    options?: { synthetic?: boolean }
  ): void {
    if (this.workingState !== state) {
      this.workingState = state;
      const sessionId = this.getSessionId();
      agentEventBus.emit(AgentEvent.WorkingStateChanged, {
        state,
        sessionId: sessionId ?? '',
        ...(options?.synthetic && { synthetic: true }),
      });
    }
  }

  // ============================================================================
  // SESSION SERVICE DELEGATION
  // These methods delegate to SessionService for operations that need direct access
  // ============================================================================

  /**
   * Get custom models from settings
   */
  getCustomModels() {
    return getSettingsService().getCustomModels();
  }

  /**
   * Process file attachments for a session
   */
  async processFileAttachments(
    sessionId: string,
    files?: Parameters<
      ReturnType<typeof getSessionService>['processFileAttachments']
    >[1]
  ) {
    return getSessionService().processFileAttachments(sessionId, files);
  }

  /**
   * Ensure session is loaded, creating it when no machine has it.
   * `cwd` is the directory the session runs in either way: entered in place
   * of a loaded session's persisted directory, or given to a new one.
   */
  async ensureSessionLoaded(
    sessionId: string,
    options: {
      /** The run's directory; a created session is saved with it. */
      cwd?: string;
      /** The run's autonomy; a created session also saves it. */
      autonomy?: SessionAutonomy;
      disableBuiltinSkills?: boolean;
    } = {}
  ): Promise<void> {
    const { cwd, autonomy, disableBuiltinSkills } = options;
    const sessionService = getSessionService();
    try {
      await this.loadSession({
        sessionId,
        autoRejectPermissionRequests: true,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(autonomy !== undefined ? { runAutonomy: autonomy } : {}),
        ...(disableBuiltinSkills !== undefined ? { disableBuiltinSkills } : {}),
      });
    } catch (error) {
      // Any other failure is about a session this machine has, which a new
      // session with its id must not replace.
      if (!(error instanceof SessionNotFoundError)) throw error;
      await refuseSessionOnAnotherMachine(sessionId);
      logWarn('[SessionController] Session not found, creating new session', {
        sessionId,
      });
      await sessionService.createSessionWithId({
        sessionId,
        cwd,
        skipRemoteCreation: true,
        autoRejectPermissionRequests: true,
        ...(autonomy !== undefined
          ? { initialSettings: autonomy, runAutonomy: autonomy }
          : {}),
        ...(disableBuiltinSkills !== undefined ? { disableBuiltinSkills } : {}),
      });
    }
  }

  private static retryHistoricalSessionTitleOnLoad(params: {
    sessionId: string;
    title?: string;
    messages: FactoryDroidMessage[];
  }): void {
    const { sessionId, title, messages } = params;

    if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
      return;
    }

    const sessionService = getSessionService();

    if (sessionService.isCurrentSessionBtwFork) {
      return;
    }

    const retryMode =
      SessionController.getHistoricalSessionTitleRetryMode(title);
    if (retryMode === HistoricalSessionTitleRetryMode.None) {
      return;
    }

    if (
      retryMode !== HistoricalSessionTitleRetryMode.Standard &&
      sessionService.getSessionTitleAutoStage(sessionId)
    ) {
      return;
    }
    // Exec sessions keep their prompt title, and forks their source's title.
    // Exec sessions written before exec runs recorded the disabled retry are
    // known only by their exec tag.
    if (
      retryMode === HistoricalSessionTitleRetryMode.FirstMessageFallback &&
      (sessionService.isSessionTitleLoadRetryDisabled(sessionId) ||
        hasExecSessionTag(sessionService.getCurrentSessionTags()))
    ) {
      return;
    }

    // Read after the summary checks: the first message can be a
    // multi-megabyte paste, and most loads stop above.
    const firstUserTurn = getFirstVisibleUserTurn(messages);
    if (!firstUserTurn) {
      return;
    }
    const firstUserText = firstUserTurn.visibleText;
    const pullRequestTitleFormatter = getPullRequestReviewTitleFormatter(
      sessionService.getCurrentSessionTags()
    );
    if (retryMode === HistoricalSessionTitleRetryMode.FirstMessageFallback) {
      // A Code Review chat's fallback title leads with its request reference,
      // except in sessions titled before the reference was added.
      const fallbackTitle = deriveSessionListingFallbackTitle(firstUserText);
      const loadedTitle = title?.trim();
      if (
        !fallbackTitle ||
        (loadedTitle !== fallbackTitle &&
          loadedTitle !== pullRequestTitleFormatter?.format(fallbackTitle))
      ) {
        return;
      }
    }
    const formatTitle =
      retryMode === HistoricalSessionTitleRetryMode.Fork
        ? (generatedTitle: string) => {
            const forkTitle = formatForkSessionTitle(generatedTitle);
            return pullRequestTitleFormatter?.format(forkTitle) ?? forkTitle;
          }
        : pullRequestTitleFormatter?.format;
    const shouldAbortRetry = (): boolean =>
      sessionService.getCurrentSessionId() !== sessionId ||
      sessionService.isSessionTitleManuallySet(sessionId);

    if (shouldAbortRetry()) {
      return;
    }

    void (async () => {
      try {
        if (shouldAbortRetry()) {
          return;
        }

        if (
          retryMode !== HistoricalSessionTitleRetryMode.FirstMessageFallback
        ) {
          const fallbackTitle = formatTitle
            ? await sessionService.generateSessionTitle(firstUserText, {
                formatTitle,
              })
            : await sessionService.generateSessionTitle(firstUserText);

          if (shouldAbortRetry()) {
            return;
          }

          if (fallbackTitle) {
            agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
              sessionId,
              title: fallbackTitle,
              updateType: SessionTitleUpdateType.FirstUserMessage,
            });
          }
        }

        const llmTitle =
          await SessionController.generateHistoricalLlmSessionTitleFromFirstMessage(
            {
              sessionId,
              firstUserText: firstUserTurn.rawText,
              formatTitle,
              titlePrefix: pullRequestTitleFormatter?.prefix,
              claimLoadRetry:
                retryMode ===
                HistoricalSessionTitleRetryMode.FirstMessageFallback,
            }
          );

        if (shouldAbortRetry()) {
          return;
        }

        if (llmTitle) {
          agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
            sessionId,
            title: llmTitle,
            updateType: SessionTitleUpdateType.LlmGenerated,
          });
        }
      } catch (error) {
        logException(error, '[SessionTitle] Failed historical title retry');
      }
    })();
  }

  /**
   * Classifies a loaded title by its text alone. FirstMessageFallback only
   * marks a candidate: the caller retries it only when it equals the fallback
   * derived from the first message.
   */
  private static getHistoricalSessionTitleRetryMode(
    title?: string
  ): HistoricalSessionTitleRetryMode {
    if (title == null) {
      return HistoricalSessionTitleRetryMode.None;
    }

    const normalizedTitle = title.trim();
    if (
      normalizedTitle.length === 0 ||
      normalizedTitle === SESSION_PLACEHOLDER_TITLE
    ) {
      return HistoricalSessionTitleRetryMode.Standard;
    }
    if (/^\[Fork\]\s*/i.test(normalizedTitle)) {
      return HistoricalSessionTitleRetryMode.Fork;
    }
    return HistoricalSessionTitleRetryMode.FirstMessageFallback;
  }

  private static async generateHistoricalLlmSessionTitleFromFirstMessage(params: {
    sessionId: string;
    firstUserText: string;
    formatTitle: ((title: string) => string) | undefined;
    titlePrefix: string | undefined;
    claimLoadRetry: boolean;
  }): Promise<string | null> {
    return generateAndUpdateSessionTitle({
      ...params,
      stage: SessionTitleAutoStage.FirstMessage,
    });
  }

  private emitSettingsChanged(changes: Partial<SessionSettings>): void {
    logInfo('[SessionController] Settings changed', { value: changes });
    const sessionId = this.getSessionId();
    agentEventBus.emit(AgentEvent.SettingsUpdated, {
      settings: changes,
      sessionId: sessionId ?? '',
    });
  }
}

// Singleton instance
let sessionControllerInstance: SessionController | null = null;
const sessionControllerDescriptor = createAgentServiceDescriptor({
  name: 'SessionController',
  lifecycle: 'agent',
  create: () => new SessionController(),
});

/**
 * Get the singleton SessionController instance
 */
export function getSessionController(): SessionController {
  const scoped = getAgentScopedService(sessionControllerDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!sessionControllerInstance) {
    sessionControllerInstance = new SessionController();
  }
  return sessionControllerInstance;
}

/**
 * Reset the singleton (useful for testing)
 */
export function resetSessionController(): void {
  sessionControllerInstance = null;
}
