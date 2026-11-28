import { COMPUTER_ID_REGEX } from '@factory/common/api/v0/computers';
import {
  convertMessageEventToFactoryDroidMessage,
  MachineConnectionType,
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
  type LoadSessionResult,
  type MissionSnapshot,
  type SandboxStatus,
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
  type SystemPromptConfig,
} from '@factory/droid-sdk-core/protocol/session';
import { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionMode,
  ToolExecutionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  deriveSessionAttributionFromPlatform,
  getFactoryCreateSessionSpanAttributes,
  getFactorySessionAttributionAttributes,
  isMeaningfulSessionSource,
  OtelTracing,
  SessionOrigin,
  SpanName,
} from '@factory/logging/tracing';
import { expandTilde } from '@factory/runtime/shell';
import {
  deriveAutonomyMode,
  hasDecoupledInteractionSettings,
  resolveInteractionSettingsWithLegacyFallback,
} from '@factory/utils/autonomy';
import { withTimeout } from '@factory/utils/function/timeout';
import {
  getBaseVariant,
  predictSelectionSwitchEffects,
  resolveProviderForSelection,
} from '@factory/utils/llm';

import { getConnectorBackendScope } from '@/api/config';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  getLatestSummaryMetaFromSession,
  isAnchoredAtLastMessage,
  serializeAndPersistForProviderSwitch,
} from '@/hooks/compaction/providerSwitchUtils';
import { loadLastSummaryMetas } from '@/hooks/compaction/summaryMeta';
import { getI18n } from '@/i18n';
import { isModelFeatureFlagEnabled } from '@/models/availability';
import { getTuiModelConfig } from '@/models/config';
import {
  prepareScriptSessionRecovery,
  startDeadScriptRunReap,
} from '@/repl/ScriptRuns';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
  setAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getMcpService } from '@/services/mcp/McpService';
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
import { getSessionService } from '@/services/SessionService';
import { generateAndUpdateSessionTitle } from '@/services/SessionTitleGenerator';
import { getSettingsService } from '@/services/SettingsService';
import { classifySessionKind } from '@/telemetry/system/initCliTracing';
import {
  invalidateConnectorToolsReminderCache,
  refreshConnectorToolsCache,
} from '@/tools/executors/client/connectors/reminder';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
import { loadMissionStateWithDetails } from '@/utils/loadMissionState';
import {
  prepareSettingsForSession,
  resolveWorkingDirectoryPath,
  startPluginInstallPass,
} from '@/utils/sessionCwd';
import { formatForkSessionTitle } from '@/utils/sessionFork';
import { getFirstVisibleUserText } from '@/utils/sessionTitleSource';
import { recordRuntimeLatency } from '@/utils/startupLatency';

import type { HbSandbox } from '@/sandbox/hackbotAirgapPolicy';

function cloneSessionMessages(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return messages.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((block) =>
          block && typeof block === 'object' ? { ...block } : block
        )
      : message.content,
  }));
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
  migrationActive?: boolean;
  /** The active migration's records directory on the session's machine. */
  migrationDirectory?: string;
  /** Derived from the local restore record so clients never see the previous models. */
  hasPendingStandardRestore?: boolean;
  /** Artifacts the session created through integrations (PRs, issues, pages). */
  artifacts?: SessionArtifact[];
}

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
  initialSettings?: Partial<SessionSettings>;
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
  /** Session title override (e.g., for Task tool subagents) */
  title?: string;
  /** Additional tool IDs to enable for this session */
  enabledToolIds?: string[];
  /** Tool IDs explicitly disabled for this session */
  disabledToolIds?: string[];
  /** Restrictive allowlist: agent may only use these tools for this session */
  restrictToolIds?: string[];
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
  /** Session source metadata re-indicated by the resuming client (in-memory). */
  sessionSource?: SessionSource;
  /** Session location re-indicated by the resuming client (in-memory). */
  sessionLocation?: SessionLocation;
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
  cwd?: string;
  hostId?: string;
  updatedAt?: number;
  settings: SessionSettings;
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
  uiRenderCutoffMessageId?: string | null;
  wasTruncatedAtCompaction?: boolean;
}

enum HistoricalSessionTitleRetryMode {
  None = 'none',
  Standard = 'standard',
  Fork = 'fork',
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

// Router/unknown ids can't be statically narrowed, so the switch is treated
// as compaction-requiring.
function computeSwitchRequiresCompaction({
  currentModelId,
  newModelId,
}: {
  currentModelId: string;
  newModelId: string;
}): boolean {
  const { requiresCompaction, losingImageSupport } =
    predictSelectionSwitchEffects(currentModelId, newModelId);
  return requiresCompaction || losingImageSupport;
}

/**
 * Converts controller-level settings to the overrides SessionService bakes
 * into a new session's initial synchronous write (avoids a race between async
 * applySettings writes and a subsequent synchronous loadSession read; see
 * FAC-17999). When only the legacy autonomyMode is provided, derives
 * interactionMode/autonomyLevel so they are included in that write.
 */
export function toSessionServiceInitialSettings(
  settings: Partial<SessionSettings>
) {
  const resolved = resolveInteractionSettingsWithLegacyFallback({
    interactionMode: settings.interactionMode,
    autonomyLevel: settings.autonomyLevel,
    autonomyMode: settings.autonomyMode,
  });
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
  };
}

const CONNECTOR_TOOL_CATALOG_REFRESH_TIMEOUT_MS = 30_000;

export class SessionController {
  private workingState: DroidWorkingState = DroidWorkingState.Idle;

  private connectorToolCatalogRefresh: Promise<void> | undefined;

  private connectorToolCatalogRefreshGeneration = 0;

  private completedConnectorToolCatalogRefreshGeneration = 0;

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
    const sessionSvc = getSessionService();
    const interactionMode = sessionSvc.getInteractionMode();
    const autonomyLevel = sessionSvc.getAutonomyLevel();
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
    };
  }

  /**
   * Get current working state
   */
  getWorkingState(): DroidWorkingState {
    return this.workingState;
  }

  /** Create a new session. Emits a `cli.create_session` span. */
  async createSession(params: CreateSessionParams = {}): Promise<string> {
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
  private getPreservableSettings(): Partial<SessionSettings> {
    const current = this.getSettings();
    // Mission interactionMode is coupled to orchestrator session metadata
    // (decompSessionType / mission linkage) that the plain session created by
    // /clear won't have. Drop it so the new session falls back to a normal
    // interaction mode instead of a Mission-looking state with no backing
    // mission; the rest of the selection is still safe to carry over.
    const preserveInteractionMode =
      current.interactionMode !== DroidInteractionMode.Mission;
    return {
      modelId: current.modelId,
      reasoningEffort: current.reasoningEffort,
      ...(preserveInteractionMode
        ? { interactionMode: current.interactionMode }
        : {}),
      autonomyLevel: current.autonomyLevel,
      specModeModelId: current.specModeModelId,
      specModeReasoningEffort: current.specModeReasoningEffort,
      systemPrompt: current.systemPrompt,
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
        let resolvedCwd: string;
        try {
          resolvedCwd = resolveWorkingDirectoryPath(requestedCwd);
        } catch (resolveError) {
          throw new InvalidSessionCwdError(
            requestedCwd,
            resolveError instanceof Error
              ? resolveError.message
              : String(resolveError),
            { cause: resolveError }
          );
        }
        sessionCwd = resolvedCwd;
        const cwdChanged = resolvedCwd !== getAgentWorkingDirectory();
        if (cwdChanged) {
          try {
            await setAgentWorkingDirectory(resolvedCwd);
          } catch (chdirError) {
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
        }
        await prepareSettingsForSession(cwdChanged);
        installPluginsAndReconcileMcp(resolvedCwd);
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
            callingSessionId: params.callingSessionId,
            callingToolUseId: params.callingToolUseId,
            title: params.title,
            organizationId: params.organizationId,
            enabledToolIds: params.enabledToolIds,
            disabledToolIds: params.disabledToolIds,
            restrictToolIds: params.restrictToolIds,
            initialSettings: serviceInitialSettings,
            autoRejectPermissionRequests:
              params.autoRejectPermissionRequests ?? false,
            ...(params.disableBuiltinSkills !== undefined
              ? { disableBuiltinSkills: params.disableBuiltinSkills }
              : {}),
          })
        : await sessionService.createNewSession({
            firstUserMessage: params.firstUserMessage,
            parentSessionId: params.parentSessionId,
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
            autoRejectPermissionRequests:
              params.autoRejectPermissionRequests ?? false,
            ...(params.disableBuiltinSkills !== undefined
              ? { disableBuiltinSkills: params.disableBuiltinSkills }
              : {}),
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

    startDeadScriptRunReap();
    logInfo('[SessionController] Session created', { sessionId });
    agentEventBus.emit(AgentEvent.SessionCreated, { sessionId });

    return sessionId;
  }

  /**
   * Load an existing session
   */
  async loadSession(params: LoadSessionParams): Promise<LoadedSessionResult> {
    if (params.remoteSnapshot) {
      return this.loadRemoteSession(params.sessionId, params.remoteSnapshot);
    }
    const sessionService = getSessionService();
    sessionService.setCurrentSessionOrigin(
      SessionController.deriveSessionOriginFromRuntime(
        params.sessionOriginHint
      ) ?? undefined
    );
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
    // The controller's own working state (flipped by AgentLoop on every
    // runtime) guards all callers by default; the optional callback adds
    // signals only the hosting runtime can see before the loop starts, e.g.
    // the exec runner's message queue (AC-597).
    const hasActiveLiveTurn = (): boolean =>
      this.workingState !== DroidWorkingState.Idle ||
      (params.hasActiveLiveTurn?.() ?? false);
    const isActiveSessionSnapshot =
      sessionService.getCurrentSessionId() === params.sessionId &&
      (liveMessages.length > 0 || hasActiveLiveTurn());

    if (isActiveSessionSnapshot && scriptRecovery.repairedMessages.length > 0) {
      conversationStateManager.mergeScriptTranscriptMessages(
        scriptRecovery.repairedMessages
      );
      liveMessages = conversationStateManager.getAllMessages();
    }

    let cwd: string | undefined;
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
    let wasTruncatedAtCompaction: boolean | undefined;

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
      cwd = getAgentWorkingDirectory();
      messages = cloneSessionMessages(liveMessages);
      title = sessionService.getSessionTitle(params.sessionId) ?? undefined;
      hostId = sessionService.getCurrentSessionHostId();
      callingSessionId = sessionService.getCallingSessionId(params.sessionId);
      callingToolUseId = sessionService.getCallingToolUseId(params.sessionId);
      decompSessionType =
        getDecompSessionTypeFromTags(sessionService.getCurrentSessionTags()) ??
        sessionService.getDecompSessionType();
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
      const session = await sessionService.loadSession(
        params.sessionId,
        loadOptions
      );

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

      cwd = session.cwd;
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
      wasTruncatedAtCompaction = session.wasTruncatedAtCompaction;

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
    let cwdChanged = false;
    let enteredCwd: string | undefined;
    if (cwd) {
      const expandedCwd = expandTilde(cwd);
      try {
        if (expandedCwd !== getAgentWorkingDirectory()) {
          await setAgentWorkingDirectory(expandedCwd);
          cwdChanged = true;
          logInfo('[SessionController] Changed directory on session load', {
            sessionId: params.sessionId,
            after: expandedCwd,
          });
        }
        enteredCwd = expandedCwd;
      } catch (error) {
        logException(
          error,
          '[SessionController] Failed to change directory on session load'
        );
      }
    }
    await prepareSettingsForSession(cwdChanged);
    if (enteredCwd) {
      installPluginsAndReconcileMcp(enteredCwd);
    }

    const missionSessionId =
      decompSessionType === DecompSessionType.Orchestrator
        ? (decompMissionId ?? params.sessionId)
        : decompMissionId;
    if (missionSessionId) {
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
      let missionResult = await loadMissionStateWithDetails(
        orchestratorMissionSessionId,
        cwd
      );
      missionSnapshot = missionResult.success ? missionResult.data : null;

      const missionStateLooksActive =
        missionSnapshot?.state === MissionState.Running ||
        missionSnapshot?.state === MissionState.Initializing ||
        missionSnapshot?.state === MissionState.OrchestratorTurn;
      const shouldReconcileStaleMissionState =
        previouslyLoadedSessionId !== params.sessionId &&
        missionStateLooksActive &&
        !isMissionRunnerActive(orchestratorMissionSessionId);

      if (shouldReconcileStaleMissionState) {
        const reconciled = await reconcileMissionStateAfterSessionLoad(
          orchestratorMissionSessionId
        );

        if (reconciled) {
          missionResult = await loadMissionStateWithDetails(
            orchestratorMissionSessionId,
            cwd
          );
          missionSnapshot = missionResult.success ? missionResult.data : null;
        }
      }
      if (missionResult.success) {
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

    // Read the summary anchor ids while awaits are still allowed: the
    // load-time env-block collapse must never drop an anchor message, and
    // nothing may await between the write-time recheck below and the write
    // itself or its live-turn guarantee (AC-597) is void. Best-effort:
    // without metas the shared resolver's fail-open covers the collapse.
    let summaryAnchorIds: string[] = [];
    try {
      const { latest, latestLlm } = await loadLastSummaryMetas(
        sessionService,
        params.sessionId
      );
      summaryAnchorIds = [
        ...new Set([latest?.anchorId, latestLlm?.anchorId]),
      ].filter((id): id is string => id !== undefined);
    } catch {
      logWarn(
        '[SessionController] Failed to load summary anchors for collapse protection'
      );
    }

    // Write-time recheck of the entry-time snapshot decision. The disk read
    // and the awaits above can race a turn that starts on this session after
    // entry (e.g. a child-session hydration load arriving while the worker's
    // first user message is still queued). By the time the stale snapshot is
    // ready the live conversation may have content or a turn may have been
    // queued; replacing live state would wipe an in-flight turn's context
    // (AC-597). Prefer live state and serve it.
    //
    // Gated on the entry-time current session: sessionService.loadSession()
    // flips getCurrentSessionId() to params.sessionId mid-await, so without
    // the previouslyLoadedSessionId conjunct a genuine switch A -> B would
    // return A's live conversation as B's (cross-session contamination).
    const liveMessagesAtWrite = conversationStateManager.getAllMessages();
    const liveStateSupersedesSnapshot =
      !isActiveSessionSnapshot &&
      previouslyLoadedSessionId === params.sessionId &&
      sessionService.getCurrentSessionId() === params.sessionId &&
      (liveMessagesAtWrite.length > 0 || hasActiveLiveTurn());
    if (liveStateSupersedesSnapshot) {
      logWarn(
        '[SessionController] Live conversation appeared during session load; keeping live state',
        {
          sessionId: params.sessionId,
          count: liveMessagesAtWrite.length,
          totalMessages: messages.length,
        }
      );
      messages = cloneSessionMessages(liveMessagesAtWrite);
      uiRenderCutoffMessageId = conversationStateManager.getUiRenderCutoff();
    }

    // CLI-1143: carry the restored last-call usage so a resumed session shows
    // context usage before its first turn (mirrors cumulative tokenUsage).
    const lastCallSnapshot = sessionService.getLastCallTokenUsage();
    const lastCallTokenUsage =
      computeLastCallCompactionTokens(lastCallSnapshot) > 0
        ? lastCallSnapshot
        : undefined;
    // Subagent spend is billed to this session, so the client-facing cost
    // readout needs the rolled-up figure. Loading a session deliberately does
    // not emit a token-usage notification, making this response the only
    // carrier for the resumed value (APP-1583).
    const inclusiveTokenUsage = tokenUsage
      ? sessionService.getInclusiveTokenUsage(tokenUsage)
      : undefined;

    const result: LoadedSessionResult = {
      sessionId: params.sessionId,
      cwd,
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
      inclusiveTokenUsage,
      lastCallTokenUsage,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      uiRenderCutoffMessageId,
      wasTruncatedAtCompaction,
    };

    // Load conversation history into ConversationStateManager
    // This ensures context is available when resuming sessions (e.g., in ACP mode)
    if (!isActiveSessionSnapshot && !liveStateSupersedesSnapshot) {
      // Anchor protection applies only when this branch replaces the
      // transcript; for a live session AgentLoop's turn-start refresh owns
      // the protection set, and a stale disk read could revert it mid-turn.
      // Empty snapshots (including handoff successors) replace history too.
      conversationStateManager.loadConversationHistory(result.messages, {
        protectedMessageIds: summaryAnchorIds,
      });
      conversationStateManager.setUiRenderCutoff(
        uiRenderCutoffMessageId ?? null
      );
    }

    // Check if the current model's provider differs from the session's provider lock.
    // If so, serialize the conversation to avoid cross-provider thinking signature errors.
    // This handles the case where a user resumes a session after switching their default model.
    // Skipped when live state superseded the snapshot: the session is mid-turn
    // on the current provider and the in-loop provider-switch path owns that case.
    if (
      !params.displayOnly &&
      !isActiveSessionSnapshot &&
      !liveStateSupersedesSnapshot &&
      result.messages.length > 0
    ) {
      try {
        const sessionProviderLock = sessionService.getLockedModelProvider();
        const currentModelId = sessionService.getActiveModel();
        // Use getTuiModelConfig().modelProvider to match the provider source
        // used when the lock was set (ensureProviderLocks uses config.provider,
        // not apiModelProvider). getModelProvider() returns apiModelProvider
        // which differs for Factory models routed via other wire formats
        // (e.g. MiniMax M2.5 locks as FACTORY but getModelProvider returns ANTHROPIC).
        const currentProvider = getTuiModelConfig(currentModelId).modelProvider;

        if (
          sessionProviderLock &&
          currentProvider !== sessionProviderLock &&
          !isAnchoredAtLastMessage(
            await getLatestSummaryMetaFromSession(
              sessionService,
              params.sessionId
            ),
            result.messages
          )
        ) {
          logInfo(
            '[SessionController] Provider mismatch on session resume, serializing',
            {
              modelProvider: currentProvider,
              source: sessionProviderLock,
              count: result.messages.length,
            }
          );
          await serializeAndPersistForProviderSwitch(sessionService, {
            sessionId: params.sessionId,
            messages: result.messages,
            destinationModelId: currentModelId,
          });
          sessionService.updateLockedModelProvider(currentProvider);
        }
      } catch (error) {
        logException(
          error,
          '[SessionController] Failed to serialize on session resume provider mismatch'
        );
      }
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
    const lastCallSnapshot = sessionService.getLastCallTokenUsage();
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
      lastCallTokenUsage:
        computeLastCallCompactionTokens(lastCallSnapshot) > 0
          ? lastCallSnapshot
          : undefined,
      ...(view.updatedAt !== undefined ? { updatedAt: view.updatedAt } : {}),
      wasTruncatedAtCompaction: view.wasTruncatedAtCompaction,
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
  setAutonomyLevel(level: AutonomyLevel): void {
    getSessionService().setAutonomyLevel(level);
  }

  /**
   * Set session tags (used for mission mode, etc.)
   */
  setTags(tags: SessionTag[] | undefined): void {
    getSessionService().setTags(tags);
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
   * Cycle through autonomy modes: Normal -> Spec -> Auto(Low) -> Auto(Medium) -> Auto(High) -> Normal
   * Used by TUI for keyboard shortcuts.
   */
  cycleAutonomyMode(): AutonomyMode {
    const newMode = getSessionService().getNextAutonomyMode();
    this.setAutonomyMode(newMode);
    return newMode;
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
   * Switch model with automatic compaction if needed.
   * This handles provider switches that require conversation serialization.
   */
  async switchModel(
    modelId: string,
    reasoningEffort?: ReasoningEffort
  ): Promise<ModelSwitchResult> {
    const currentSettings = this.getSettings();
    const requiresCompaction = computeSwitchRequiresCompaction({
      currentModelId: currentSettings.modelId,
      newModelId: modelId,
    });

    let compactionPerformed = false;

    if (requiresCompaction) {
      try {
        compactionPerformed = await this.performCompactionForModelSwitch(
          resolveProviderForSelection(modelId),
          modelId
        );
      } catch (error) {
        return {
          success: false,
          compactionPerformed: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to serialize conversation for model switch',
        };
      }
    }

    if (reasoningEffort !== undefined) {
      this.setModel(modelId, reasoningEffort);
    } else {
      this.setModel(modelId);
    }

    logInfo('[SessionController] Model switched', {
      modelId,
      compactionWasPerformed: compactionPerformed,
    });
    Metrics.addToCounter(Metric.SESSION_MODEL_SWITCH_COUNT, 1, { modelId });

    return { success: true, compactionPerformed };
  }

  /**
   * Switch spec mode model with automatic compaction if needed.
   * Same as switchModel but operates on the spec mode model slot.
   */
  async switchSpecModeModel(
    modelId: string,
    reasoningEffort?: ReasoningEffort
  ): Promise<ModelSwitchResult> {
    const sessionService = getSessionService();
    const currentSpecModel = sessionService.getSpecModeModel();
    const requiresCompaction = computeSwitchRequiresCompaction({
      currentModelId: currentSpecModel,
      newModelId: modelId,
    });

    let compactionPerformed = false;

    if (requiresCompaction) {
      try {
        compactionPerformed = await this.performCompactionForModelSwitch(
          resolveProviderForSelection(modelId),
          modelId
        );
      } catch (error) {
        return {
          success: false,
          compactionPerformed: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to serialize conversation for spec mode model switch',
        };
      }
    }

    if (reasoningEffort !== undefined) {
      this.setSpecModeModel(modelId, reasoningEffort);
    } else {
      this.setSpecModeModel(modelId);
    }

    logInfo('[SessionController] Spec mode model switched', {
      modelId,
      compactionWasPerformed: compactionPerformed,
    });

    return { success: true, compactionPerformed };
  }

  /**
   * Perform compaction/serialization for provider switch if needed.
   * Returns true if compaction was performed.
   */
  private async performCompactionForModelSwitch(
    newProvider: ModelProvider,
    newModelId: string
  ): Promise<boolean> {
    const sessionId = this.getSessionId();
    if (!sessionId) return false;

    const sessionService = getSessionService();
    // The transcript of a droid on another machine lives there; its daemon
    // serializes for the new provider when update_session_settings switches
    // the model.
    if (sessionService.isViewingRemoteSession()) return false;
    const events = await sessionService.getAllMessageEvents();
    if (events.length === 0) return false;

    const latestSummary = await getLatestSummaryMetaFromSession(
      sessionService,
      sessionId
    );

    if (isAnchoredAtLastMessage(latestSummary, events)) {
      sessionService.updateLockedModelProvider(newProvider);
      return false;
    }

    await serializeAndPersistForProviderSwitch(sessionService, {
      sessionId,
      messages: events.map(convertMessageEventToFactoryDroidMessage),
      destinationModelId: newModelId,
    });

    sessionService.updateLockedModelProvider(newProvider);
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
  setWorkingState(state: DroidWorkingState): void {
    if (this.workingState !== state) {
      this.workingState = state;
      const sessionId = this.getSessionId();
      agentEventBus.emit(AgentEvent.WorkingStateChanged, {
        state,
        sessionId: sessionId ?? '',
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
   * Ensure session is loaded (creates if needed) - for defensive loading.
   */
  async ensureSessionLoaded(
    sessionId: string,
    cwd?: string,
    options: { disableBuiltinSkills?: boolean } = {}
  ): Promise<void> {
    const sessionService = getSessionService();
    try {
      await this.loadSession({
        sessionId,
        autoRejectPermissionRequests: true,
        ...(options.disableBuiltinSkills !== undefined
          ? { disableBuiltinSkills: options.disableBuiltinSkills }
          : {}),
      });
    } catch (error) {
      logWarn('[SessionController] Session not found, creating new session', {
        sessionId,
        cause: error,
      });
      await sessionService.createSessionWithId({
        sessionId,
        cwd,
        skipRemoteCreation: true,
        autoRejectPermissionRequests: true,
        ...(options.disableBuiltinSkills !== undefined
          ? { disableBuiltinSkills: options.disableBuiltinSkills }
          : {}),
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

    const retryMode = SessionController.getHistoricalSessionTitleRetryMode({
      title,
    });
    if (retryMode === HistoricalSessionTitleRetryMode.None) {
      return;
    }

    if (
      retryMode === HistoricalSessionTitleRetryMode.Fork &&
      sessionService.getSessionTitleAutoStage(sessionId)
    ) {
      return;
    }

    const firstUserText = getFirstVisibleUserText(messages);
    if (!firstUserText) {
      return;
    }
    const formatTitle =
      retryMode === HistoricalSessionTitleRetryMode.Fork
        ? formatForkSessionTitle
        : undefined;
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

        const llmTitle = formatTitle
          ? await SessionController.generateHistoricalLlmSessionTitleFromFirstMessage(
              sessionId,
              firstUserText,
              formatTitle
            )
          : await SessionController.generateHistoricalLlmSessionTitleFromFirstMessage(
              sessionId,
              firstUserText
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

  private static getHistoricalSessionTitleRetryMode(params: {
    title?: string;
  }): HistoricalSessionTitleRetryMode {
    const effectiveTitle = params.title;
    if (effectiveTitle == null) {
      return HistoricalSessionTitleRetryMode.None;
    }

    const normalizedTitle = effectiveTitle.trim();
    if (
      normalizedTitle.length === 0 ||
      normalizedTitle === SESSION_PLACEHOLDER_TITLE
    ) {
      return HistoricalSessionTitleRetryMode.Standard;
    }
    if (/^\[Fork\]\s*/i.test(normalizedTitle)) {
      return HistoricalSessionTitleRetryMode.Fork;
    }
    return HistoricalSessionTitleRetryMode.None;
  }

  private static async generateHistoricalLlmSessionTitleFromFirstMessage(
    sessionId: string,
    firstUserText: string,
    formatTitle?: (title: string) => string
  ): Promise<string | null> {
    return generateAndUpdateSessionTitle({
      sessionId,
      stage: SessionTitleAutoStage.FirstMessage,
      firstUserText,
      formatTitle,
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
