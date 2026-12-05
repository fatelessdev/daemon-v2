import {
  askUserTool,
  connectAppTool,
  exitSpecModeTool,
  fetchUrlTool,
  HUMAN_INPUT_TOOL_IDS,
  listSettingsTool,
  messageUserTool,
  proposeMissionTool,
  requestAttentionTool,
  scriptCliTool,
  structuredOutputCliTool,
  stageSettingsChangesTool,
  taskCliTool,
  taskOutputCliTool,
  taskStopCliTool,
  upgradeSessionModelCliTool,
  waitForScriptCliTool,
  webSearchTool,
} from '@factory/droid-core/tools/definitions';
import { UPGRADE_SESSION_MODEL_TOOL_ID } from '@factory/droid-core/tools/definitions/cli';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session/sources/enums';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import {
  getCachedPrincipalKind,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { isRouterModel, resolveFileEditToolProfile } from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';
import {
  getMissionSessionRoleFromTags,
  hasRemoteDelegationsSessionTag,
  hasMissionV2SessionTag,
  hasSubagentSessionTag,
  isMissionV2OrchestratorSession,
} from '@factory/utils/session';

import { getRuntimeAuthConfig } from '@/environment';
import { getTuiModelConfig } from '@/models/config';
import { isSessionModelUpgradeUsable } from '@/models/sessionModelUpgrade';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { resolveToolExecutionMode } from '@/repl/toolExecutionMode';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import type {
  ToolEnablementResult,
  ToolExecutionSurfacePolicy,
  ToolModelContext,
} from '@/utils/toolAvailability/types';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

const TOP_LEVEL_SCRIPT_TOOL_NAMES = new Set([
  askUserTool.llmId,
  scriptCliTool.llmId,
  waitForScriptCliTool.llmId,
  exitSpecModeTool.llmId,
  proposeMissionTool.llmId,
  // A MessageUser post and a RequestAttention request are read back from
  // their top-level call in the transcript, which a call made inside Script
  // does not leave.
  messageUserTool.llmId,
  requestAttentionTool.llmId,
  upgradeSessionModelCliTool.llmId,
  structuredOutputCliTool.llmId,
  stageSettingsChangesTool.llmId,
]);
const SCRIPT_CARRIER_TOOL_IDS = new Set([
  scriptCliTool.id,
  waitForScriptCliTool.id,
]);
const TOP_LEVEL_SUBAGENT_CONTROL_TOOL_NAMES = new Set([
  taskOutputCliTool.llmId,
  taskStopCliTool.llmId,
]);
/**
 * Return whether a catalog tool belongs on the requested direct or Script
 * surface. Model/feature/session enablement remains owned by
 * `evaluateToolEnabled`; this helper only applies execution-mode topology.
 */
export function isToolNameAvailableOnExecutionSurface({
  toolName,
  surface,
  policy,
}: {
  toolName: string;
  surface: ToolExecutionSurface;
  policy: ToolExecutionSurfacePolicy;
}): boolean {
  if (surface === ToolExecutionSurface.Direct) {
    return (
      policy.mode !== ToolExecutionMode.ScriptOnly ||
      TOP_LEVEL_SCRIPT_TOOL_NAMES.has(toolName) ||
      TOP_LEVEL_SUBAGENT_CONTROL_TOOL_NAMES.has(toolName) ||
      (!policy.allowSubagentsInScripts && toolName === taskCliTool.llmId)
    );
  }

  if (policy.mode === ToolExecutionMode.DirectOnly) {
    return false;
  }
  if (
    TOP_LEVEL_SCRIPT_TOOL_NAMES.has(toolName) ||
    TOP_LEVEL_SUBAGENT_CONTROL_TOOL_NAMES.has(toolName)
  ) {
    return false;
  }
  return toolName !== taskCliTool.llmId || policy.allowSubagentsInScripts;
}

/**
 * Whether a catalog of `catalogToolNames` lets the model call `toolName`:
 * on the direct surface, or on the Script surface while Script, its carrier,
 * is in the catalog.
 */
export function isToolCallableInCatalog({
  toolName,
  catalogToolNames,
  policy,
}: {
  toolName: string;
  catalogToolNames: ReadonlySet<string>;
  policy: ToolExecutionSurfacePolicy;
}): boolean {
  if (!catalogToolNames.has(toolName)) return false;
  return (
    isToolNameAvailableOnExecutionSurface({
      toolName,
      surface: ToolExecutionSurface.Direct,
      policy,
    }) ||
    (catalogToolNames.has(scriptCliTool.llmId) &&
      isToolNameAvailableOnExecutionSurface({
        toolName,
        surface: ToolExecutionSurface.Script,
        policy,
      }))
  );
}

// Remote-delegated sessions (Slack, Linear, Jira, Teams, Droid API) must run
// autonomously: the human-input tools (AskUser) block the
// run on a user round-trip and ExitSpecMode blocks on plan approval. Prompt
// guidance alone is not enforced, so these tools are disabled at the
// enablement layer whenever the session carries the `remote-delegations` tag. The backend stamps the tag
// on every delegation session (both computer and workspace spines,
// config-resolved or not), and the Task tool propagates it to subagent
// spawns, so the gate holds for the whole delegation tree.
const DELEGATION_BLOCKED_TOOL_IDS = new Set<string>([
  ...HUMAN_INPUT_TOOL_IDS,
  exitSpecModeTool.id,
]);

// Only the desktop and web clients send a settings catalog. The origin is
// fixed when the session is created or loaded, so the tools array does not
// change with which message arrived last. Workstreams sessions other than
// agents (see sessionToolPredicate) always offer these tools: agent reports
// and orchestrator messages reload them under another surface, and a tools
// array that followed the origin would rewrite the prompt cache on each of
// them. Without a catalog the executors refuse.
const APP_SURFACE_TOOL_IDS = new Set<string>([
  listSettingsTool.id,
  stageSettingsChangesTool.id,
]);
const APP_SURFACE_SESSION_ORIGINS = new Set<SessionOrigin | undefined>([
  SessionOrigin.Desktop,
  SessionOrigin.Web,
]);

/**
 * Subagents and mission workers are driven by another agent, and a
 * non-interactive run has nobody at the keyboard: in none of them does a
 * person read a todo list or answer a prompt.
 */
function isUnattendedSession(tags: SessionTag[] | undefined): boolean {
  return (
    hasSubagentSessionTag(tags) ||
    getMissionSessionRoleFromTags(tags) === DecompSessionType.Worker ||
    getDroidRuntimeService().isNonInteractiveCLIMode()
  );
}

/**
 * A Missions 2.0 orchestrator dispatches agents asynchronously and ends its
 * turn while their work is still in flight, so a todo list there never
 * settles and keeps producing "Plan is up-to-date" noise in the transcript.
 */
export function isTodoWriteEnabledForSession(
  tags: SessionTag[] | undefined = getSessionService().getCurrentSessionTags()
): boolean {
  return !isUnattendedSession(tags) && !isMissionV2OrchestratorSession(tags);
}

/**
 * Whether anyone could answer a question this session asks: remote
 * delegations, unattended sessions, and sessions started with AskUser
 * disabled (one-shot exec and automation runs) have no
 * respondent, and a session can disable the AskUser tool without disabling
 * anything else. Unlike `canSessionAskUser`, this omits the TUI-origin
 * check: daemon sessions opened from desktop or web clients can answer
 * AskUser questions too.
 */
export function canSessionAnswerAskUser(): boolean {
  const sessionService = getSessionService();
  const tags = sessionService.getCurrentSessionTags();
  if (hasRemoteDelegationsSessionTag(tags) || isUnattendedSession(tags)) {
    return false;
  }
  const disabledToolIds = sessionService.getDisabledToolIds();
  return (
    !disabledToolIds.includes(askUserTool.id) &&
    !disabledToolIds.includes(askUserTool.llmId)
  );
}

/**
 * Whether the current session can put an interactive prompt (the Slack
 * channel picker) in front of a person. Only the terminal renders picker
 * panels, and the TUI stamps its origin on the sessions it opens, so a
 * desktop or web client attached to the same daemon never gets one it cannot
 * show.
 */
export function canSessionAskUser(): boolean {
  if (getSessionService().getCurrentSessionOrigin() !== SessionOrigin.CliTui) {
    return false;
  }
  return canSessionAnswerAskUser();
}

/**
 * The model-only inputs of `evaluateToolEnabled`. Resolving a custom model
 * fuzzy-matches the whole registry, so a pass over the catalog resolves its
 * model once and evaluates every tool against the same context.
 */
export function resolveToolModelContext(modelId: string): ToolModelContext {
  const modelProvider = getTuiModelConfig(modelId).modelProvider;
  const customModel = findCustomModel(
    modelId,
    getSettingsService().getCustomModels()
  );
  const fileEditToolProfile = resolveFileEditToolProfile({
    modelId,
    customModel: customModel ?? undefined,
  });
  return { modelId, modelProvider, fileEditToolProfile };
}

export function evaluateToolEnabled(
  tool: FactoryTool,
  { modelId, modelProvider, fileEditToolProfile }: ToolModelContext,
  options: {
    enabledToolIds?: string[];
    /** Mode requested for a session that does not exist yet. */
    toolExecutionMode?: ToolExecutionMode;
  } = {}
): ToolEnablementResult {
  // Our build runs FetchUrl and WebSearch on this machine under airgap
  // (tools/executors/client/local-web), so they stay.
  if (
    tool.backendOnly &&
    getRuntimeAuthConfig().airgapEnabled &&
    tool.id !== fetchUrlTool.id &&
    tool.id !== webSearchTool.id
  ) {
    return { enabled: false, modelProvider };
  }

  // Org-managed `webSearchDisabled`. Evaluated here rather than at
  // registration so every catalog surface (top-level list, deferred reminder,
  // ToolSearch, Script) sees the same answer and a policy that hydrates after
  // registration is honored on the next turn. The backend web-search route
  // enforces the same control server-side.
  if (
    tool.id === webSearchTool.id &&
    getSettingsService().isWebSearchDisabled()
  ) {
    return { enabled: false, modelProvider };
  }

  // Customer deployments deny the Factory web-search route and Prem does not
  // serve it, so WebSearch can never succeed there. FetchUrl stays available
  // because it reads Factory docs locally on these deployments.
  if (
    tool.id === webSearchTool.id &&
    getCustomerPremOrigin(getRuntimeAuthConfig())
  ) {
    return { enabled: false, modelProvider };
  }

  if (
    DELEGATION_BLOCKED_TOOL_IDS.has(tool.id) &&
    hasRemoteDelegationsSessionTag(getSessionService().getCurrentSessionTags())
  ) {
    return { enabled: false, modelProvider };
  }

  if (
    APP_SURFACE_TOOL_IDS.has(tool.id) &&
    !hasMissionV2SessionTag(getSessionService().getCurrentSessionTags()) &&
    !APP_SURFACE_SESSION_ORIGINS.has(
      getSessionService().getCurrentSessionOrigin()
    )
  ) {
    return { enabled: false, modelProvider };
  }

  // Tool-list builders run before primeForMessage primes `effective`.
  // getDisplayActiveModel() (not getDisplayModel()) so spec-mode
  // sessions gate on the active spec model -- matching primeForMessage.
  // Before a session exists (exec boot: `resolveToolSelection` runs
  // ahead of SessionService initialization), getDisplayActiveModel()
  // falls back to the user's settings default, which can be Auto Model
  // even when the caller passed an explicit `--model <id>` -- so until
  // a session is active only the caller-provided `modelId` (e.g.
  // `options.model` = "auto" for `droid exec --model auto`) is trusted.
  //
  // The turn gate applies even when `effective` is primed: the cached
  // pick is retained while either slot (main or spec) is still Auto
  // Model, so its presence alone does not mean the current turn is
  // router-driven. Explicit-model turns must not see the tool, at the
  // cost of a prompt-cache break when the active slot toggles between
  // Auto Model and an explicit model without changing the concrete model.
  if (tool.id === UPGRADE_SESSION_MODEL_TOOL_ID) {
    const sessionService = getSessionService();
    const routerModelId = isRouterModel(modelId)
      ? modelId
      : sessionService.getCurrentSessionId() !== null
        ? sessionService.getDisplayActiveModel()
        : modelId;
    if (!isRouterModel(routerModelId)) {
      return { enabled: false, modelProvider };
    }
    const effective = sessionService.getEffectiveFactoryRouterModel();
    if (effective === undefined) {
      return { enabled: true, modelProvider };
    }
    return {
      enabled: isSessionModelUpgradeUsable(effective, routerModelId),
      modelProvider,
    };
  }

  // Script follows the session's tool execution mode, which the session
  // resolves from its model when it is created. Exec selects tools before it
  // creates the session, while the session service still reports direct
  // tools, so until a session exists, resolve the mode session creation will:
  // the requested mode, else the one set before the session existed.
  if (SCRIPT_CARRIER_TOOL_IDS.has(tool.id)) {
    const sessionService = getSessionService();
    if (sessionService.getCurrentSessionId() === null) {
      const mode = getEffectiveToolExecutionMode(
        resolveToolExecutionMode({
          modelId,
          override:
            options.toolExecutionMode ??
            sessionService.getToolExecutionModeOverride(),
        })
      );
      return { enabled: mode !== ToolExecutionMode.DirectOnly, modelProvider };
    }
  }

  const flag = tool.isToolEnabled;
  if (typeof flag === 'boolean') {
    return { enabled: flag, modelProvider };
  }

  if (typeof flag === 'function') {
    try {
      const enabledToolIds =
        options.enabledToolIds ?? getSessionService().getEnabledToolIds();
      const droidRuntime = getDroidRuntimeService();

      const enabled = flag({
        context: [],
        mcpServers: [],
        sessionId: '',
        modelProvider,
        droidId: null,
        machineConnectionType: null,
        fileEditToolProfile,
        orgToolSettings: { browserToolsEnabled: true },
        cliDroidMode: droidRuntime.getDroidMode(),
        askUserToolEnabled: true,
        enabledToolIds,
        principalKind: getCachedPrincipalKind(),
      });

      return { enabled, modelProvider };
    } catch (error) {
      logWarn('Failed to evaluate tool availability', {
        error,
        toolId: tool.id,
      });
      return { enabled: false, modelProvider };
    }
  }

  return { enabled: true, modelProvider };
}

/**
 * Whether the current session can hand the user a connector link: ConnectApp
 * is enabled for this session and not disabled for it. Exec, automation, and
 * service-account sessions cannot, so guidance there must not point at it.
 */
export function canSessionConnectApps(modelId: string): boolean {
  // ConnectApp's id and llmId are the same name, so one check covers both.
  return (
    !getSessionService().getDisabledToolIds().includes(connectAppTool.id) &&
    evaluateToolEnabled(connectAppTool, resolveToolModelContext(modelId))
      .enabled
  );
}
