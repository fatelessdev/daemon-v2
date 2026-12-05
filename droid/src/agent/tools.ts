import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { LLMModel } from '@factory/common/llm';
import { MissionV2SessionKind } from '@factory/common/session';
import { type Skill } from '@factory/common/settings';
import {
  applyPatchCliTool,
  askUserTool,
  AUTOMATION_WRITE_TOOL_IDS,
  createAutomationCliTool,
  createCliTool,
  createTaskTool,
  deleteTaskTool,
  dismissHandoffItemsTool,
  editCliTool,
  endFeatureRunTool,
  executeCliTool,
  exitSpecModeTool,
  fetchUrlTool,
  generateDroidCliTool,
  generateImageTool,
  getCreateTaskExperimentInputJsonSchema,
  getGenerateImageDescription,
  getGenerateImageInputJsonSchema,
  getFetchUrlDescription,
  getSendMessageOrchestratorInputJsonSchema,
  getSpawnAgentInputJsonSchema,
  getUpdateTaskExperimentInputJsonSchema,
  ARCHIVE_AGENT_TOP_LEVEL_DESCRIPTION,
  archiveAgentTool,
  RENAME_AGENT_TOP_LEVEL_DESCRIPTION,
  renameAgentTool,
  SPAWN_AGENT_ONE_MACHINE_DESCRIPTION,
  SPAWN_AGENT_TASK_REQUIRED_PARAGRAPH,
  SPAWN_AGENT_TOP_LEVEL_DESCRIPTION,
  SPAWN_AGENT_TOP_LEVEL_MACHINES_DESCRIPTION,
  getWebSearchDescription,
  globSearchCliTool,
  grepSearchCliTool,
  HUMAN_INPUT_TOOL_IDS,
  listSettingsTool,
  listTasksTool,
  lsCliTool,
  parallelWebSearchToolInputJsonSchema,
  proposeMissionTool,
  readTaskTool,
  REQUEST_ATTENTION_THREAD_POSTING_THREAD_ID_DESCRIPTION,
  REQUEST_ATTENTION_THREAD_POSTING_SECTION,
  requestAttentionTool,
  scriptCliTool,
  SEND_MESSAGE_AGENT_DESCRIPTION,
  sendMessageTool,
  SET_PR_AUTOFIX_AGENT_DESCRIPTION,
  setPrAutofixTool,
  skillTool,
  spawnAgentTool,
  stageSettingsChangesTool,
  startMissionRunTool,
  taskCliTool,
  taskOutputCliTool,
  taskStopCliTool,
  todoWriteTool,
  UPDATE_TASK_EXPERIMENT_DESCRIPTION,
  updateTaskTool,
  UPGRADE_SESSION_MODEL_SUBAGENT_DESCRIPTION,
  upgradeSessionModelCliTool,
  webSearchTool,
  youWebSearchToolInputJsonSchema,
  youWebSearchToolWithoutKnowledgeInputJsonSchema,
} from '@factory/droid-core/tools/definitions';
import { getAskUserQuestionsDescription } from '@factory/droid-core/tools/definitions/cli';
import {
  ASK_USER_QUEUED_QUESTIONS_SECTION,
  ASK_USER_THREAD_POSTING_THREAD_ID_DESCRIPTION,
  ASK_USER_THREAD_POSTING_SECTION,
  INDEPENDENT_WORK_USE,
  loopCommandNames,
  SESSION_LOOP_USE,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { getExecuteCliDescription } from '@factory/droid-core/tools/definitions/cli/executeCli';
import {
  EXECUTE_RISK_PARAM_KEYS,
  executeCliMinimalInputJsonSchema,
  getExecuteRiskLevelDescription,
} from '@factory/droid-core/tools/definitions/cli/schema';
import {
  TODO_WRITE_ACTION_TOOLS,
  TODO_WRITE_ACTION_TOOLS_SEARCH_IN_EXECUTE,
} from '@factory/droid-core/tools/definitions/todo';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  DraftToolFeedback,
  FactoryTool,
  ToolOverrides,
} from '@factory/droid-core/tools/types';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  ModelID,
  ModelProvider,
  ThinkingDisplay,
} from '@factory/droid-sdk-core/protocol/llm';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import {
  droidCommandLlmId,
  RiskLevel,
  TOOL_LLM_ID_CONNECTOR_SEARCH,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
} from '@factory/droid-sdk-core/protocol/tools';
import { logException, logInfo, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getCachedPrincipalKind,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';
import { assertNever } from '@factory/utils/errors';
import { isRecord } from '@factory/utils/json';
import {
  getModel,
  isRegisteredModelId,
  resolveCustomModelCapabilityId,
  usesWebSearchToolSelectionGuidance,
} from '@factory/utils/llm';
import { claudeModelSupportsThinkingDisplayUpdates } from '@factory/utils/llm/providers/anthropic';
import { hasSelectableMissionMachines } from '@factory/utils/mission';
import {
  findCustomModel,
  resolveEffectiveModelId,
} from '@factory/utils/models';
import {
  getMissionV2SessionKind,
  getMissionV2SessionTagMetadata,
  hasSubagentSessionTag,
  isMissionV2ToolMessagingOn,
} from '@factory/utils/session';
import {
  isLocalReadOnlyShellSearchCommand,
  isWindowsNetworkPath,
  ShellSearchDialect,
} from '@factory/utils/shell';
import { sanitizeSkillName } from '@factory/utils/skills';

import {
  authorizeExecuteCall,
  resolveConfirmationSessionPolicy,
  resolveExecuteConfirmationBasis,
} from '@/agent/autonomy';
import {
  isToolAvailableUnderChildCapabilityPolicy,
  isToolGrantedByConfiguredChildCapability,
} from '@/agent/childCapabilityToolAccess';
import {
  buildRetiredConnectorSearchMessage,
  catalogSpellingFor,
} from '@/agent/deferredTools';
import {
  ExecuteAuthorizationKind,
  PolicyInputCheck,
  ProducedShape,
  ToolInputIssueCode,
  ToolInputSource,
  ToolOutcomeKind,
} from '@/agent/enums';
import { fileWriteTargets } from '@/agent/file-edit/utils';
import {
  findToolInputProblem,
  repairToolInput,
  reportToolInputProblem,
  toolInputProblemDenial,
} from '@/agent/toolInputValidation';
import {
  isToolResultBlocks,
  modelResult,
  programOutput,
} from '@/agent/toolOutcome';
import {
  captureTurnAttribution,
  getTurnToolContext,
  openEagerTurnToolContext,
} from '@/agent/turnContext';
import type {
  AdmittedTool,
  CatalogToolDescriptor,
  ModelToolResult,
  PolicyInputDenial,
  PostToolUseHookResult,
  PreToolUsePreflightDenial,
  PreToolUsePreflightResult,
  ProducedOutcome,
  ProducedResult,
  ProgramToolResult,
  ResultBound,
  ToolCatalogInputs,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolInputIssue,
  ToolInputProblem,
  ToolOutcome,
} from '@/agent/types';
import { EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX } from '@/constants/constants';
import { getExecutionPolicy } from '@/core/executionPolicy';
import { getRuntimeAuthConfig } from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { isToolAllowedInSideChat } from '@/exec/tool-groups';
import { HookEventName } from '@/hooks/enums';
import {
  HookStopError,
  ToolFeedbackError,
  ToolExecutionControlError,
} from '@/hooks/errors';
import {
  buildLlmidToIdMap,
  FILE_MOD_TOOL_IDS,
} from '@/hooks/segmentToolUsesByConcurrency';
import type { HookInput, ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { exactSelector } from '@/mcp/utils';
import { getTuiModelConfig } from '@/models/config';
import { isFusionActive } from '@/models/fusion';
import { isFusionHelperContext } from '@/models/fusionSidekick';
import { nestedToolInputDeclaresFields } from '@/repl/nestedToolDeclarations';
import {
  getEffectiveToolExecutionMode,
  getToolExecutionSurfacePolicy,
} from '@/repl/settings';
import type { ScriptBinding } from '@/repl/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  checkHackbotAirgapViolations,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import { staysDeferred } from '@/sandbox/hackbotAirgapPolicy';
import { requestToolSandboxAccess } from '@/sandbox/sandboxGuard';
import {
  checkSandboxViolationsForTool,
  waitForSandboxInitialization,
} from '@/sandbox/sandboxPreCheck';
import { isQueuedAskUserOffered } from '@/services/askUser/queuedAskUser';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { buildSideChatDenialMessage } from '@/services/delegatedSession/permissionGate';
import {
  areSearchToolsRolledIntoExecute,
  getExecRuntimeConfig,
  getExecuteShellSearchDialect,
} from '@/services/ExecRuntimeConfigService';
import {
  convertAutonomyModeToPermissionMode,
  executeHooksWithDisplay,
} from '@/services/hook-utils';
import { getAgentIdeClient } from '@/services/IdeContextManager';
import { getMcpService } from '@/services/mcp/McpService';
import { getDecompSessionTypeFromTags } from '@/services/mission/sessionTags';
import { SpawnAgentTaskIdMode } from '@/services/mission-v2/enums';
import {
  isMissionV2ToolName,
  mayCallMissionV2Tool,
} from '@/services/mission-v2/session';
import { getSpawnAgentTaskIdMode } from '@/services/mission-v2/tasks';
import {
  isRiskClassificationShadowEnabled,
  observeIndependentRiskClassification,
} from '@/services/RiskClassificationService';
import { recordSessionArtifactsFromToolResult } from '@/services/session-artifacts/detectors';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  getAvailableSkillsForReminder,
  getModelInvocableSkills,
  getStableSkillToolDescription,
  loadTurnSkills,
} from '@/skills/availableSkillsReminder';
import { MAX_TRACKED_SESSION_ENTRIES } from '@/telemetry/agent/constants';
import { ToolDecisionSource } from '@/telemetry/agent/enums';
import {
  recordAgentTurnToolCall,
  recordAgentTurnToolCallFailure,
} from '@/telemetry/agentTurnMetrics';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import {
  composeTaskToolDescription,
  hasCustomDroidsForSession,
} from '@/tools/descriptions/taskToolDescription';
import { filterMcpToolsCoveredByConnectors } from '@/tools/executors/client/connectors/catalog';
import {
  isUnifiedToolGatewayActive,
  setConnectorConnectivityUnknown,
} from '@/tools/executors/client/connectors/connector-gateway';
import { resolveConnectorSessionId } from '@/tools/executors/client/connectors/connector-session';
import {
  getRegisteredConnectorToolOf,
  hasRegisteredConnectorTools,
  mayReferenceConnectorTool,
  reconcileConnectorTools,
} from '@/tools/executors/client/connectors/connector-tool-registry';
import {
  getConnectedConnectorTools,
  prepareConnectorToolsForTurn,
} from '@/tools/executors/client/connectors/connector-tools-selection';
import { prewarmConnectorToolsCache } from '@/tools/executors/client/connectors/reminder';
import { resolveSvgAuthorModelId } from '@/tools/executors/client/generate-image-cli';
import { reconcileIdeTools } from '@/tools/executors/client/ide/ide-tool-registry';
import {
  formatToolNotFoundMessage,
  getDeferredToolsForSearch,
} from '@/tools/executors/client/tool-search-cli';
import { getTUIToolRegistry } from '@/tools/registry';
import { CliClientToolDependencies } from '@/tools/types';
import { resolveActiveModel } from '@/utils/modelUtils';
import { projectToolResult } from '@/utils/outputTransform';
import { getRuntimeShell } from '@/utils/runtimeShell';
import {
  evaluateToolEnabled,
  isTodoWriteEnabledForSession,
  isToolCallableInCatalog,
  isToolNameAvailableOnExecutionSurface,
  resolveToolModelContext,
} from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import type { ToolModelContext } from '@/utils/toolAvailability/types';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

// Tool IDs for mission decomposition - used to gate tools by session type
const ORCHESTRATOR_TOOL_IDS = new Set([
  proposeMissionTool.id,
  startMissionRunTool.id,
  dismissHandoffItemsTool.id,
]);
// TODO: add a canonical select_feature tool definition (currently CLI-only).
const WORKER_TOOL_IDS = new Set([endFeatureRunTool.id]);
// Tools that must be stripped from worker sessions in addition to the
// orchestrator-only set. The human-input tools (AskUser) have
// no interactive user to answer inside a mission worker and would
// otherwise hang or be auto-cancelled with no recourse, wasting a turn and
// risking a mission stall.
const WORKER_FORBIDDEN_TOOL_IDS = new Set([
  ...ORCHESTRATOR_TOOL_IDS,
  ...HUMAN_INPUT_TOOL_IDS,
  listSettingsTool.id,
  stageSettingsChangesTool.id,
]);
// Task and the human-input tools remain unavailable to Task children in this
// depth-one rollout. filterDecompTools owns the compiled leaf-policy check.
// UpgradeSessionModel is intentionally NOT stripped: a subagent can run on the
// router (Auto), where self-upgrade is the mechanism that lets it recover from
// an under-powered initial pick. The tool is already router-scoped via
// evaluateToolEnabled, so it never surfaces for a fixed-model subagent; its
// subagent-referencing description text is trimmed in generateToolsFromRegistry
// instead of removing the capability.
const SUBAGENT_FORBIDDEN_TOOL_IDS = new Set([
  ...HUMAN_INPUT_TOOL_IDS,
  taskCliTool.id,
  taskOutputCliTool.id,
  taskStopCliTool.id,
  generateDroidCliTool.id,
  listSettingsTool.id,
  stageSettingsChangesTool.id,
]);
// Rolled into Execute: filtered from the model's toolset but kept registered so
// historical sessions still render and any stray call still resolves.
const SEARCH_TOOL_IDS_ROLLED_INTO_EXECUTE = new Set([
  lsCliTool.id,
  grepSearchCliTool.id,
  globSearchCliTool.id,
]);

const FILE_EDIT_TOOL_IDS = new Set([
  createCliTool.id,
  editCliTool.id,
  applyPatchCliTool.id,
]);
// A top-level session reads and hands work off; it can't edit code or run a
// shell, so that work goes to a session or workstream instead. Task is
// dropped with them because its subagents can do both.
const TOP_LEVEL_FORBIDDEN_TOOL_IDS = new Set([
  ...FILE_EDIT_TOOL_IDS,
  executeCliTool.id,
  taskCliTool.id,
  taskOutputCliTool.id,
  taskStopCliTool.id,
  generateDroidCliTool.id,
]);
// An orchestrator coordinates rather than plans in spec mode, and delegates
// through its agents rather than subagents. An agent answers to its
// orchestrator, not to the app's settings card, and runs without spec mode, so
// a plan it proposed would block on an approval nobody asked for.
const MISSION_V2_ORCHESTRATOR_FORBIDDEN_TOOL_IDS = new Set([
  exitSpecModeTool.id,
  taskCliTool.id,
  taskOutputCliTool.id,
  taskStopCliTool.id,
]);
const MISSION_V2_AGENT_FORBIDDEN_TOOL_IDS = new Set([
  exitSpecModeTool.id,
  listSettingsTool.id,
  stageSettingsChangesTool.id,
]);
const LEGACY_FILE_TOOL_NAMES = new Set(['Write', 'MultiEdit']);
const WORKSTREAM_TASK_TOOL_IDS = new Set([
  createTaskTool.id,
  readTaskTool.id,
  listTasksTool.id,
  updateTaskTool.id,
  deleteTaskTool.id,
]);

type SessionToolContext = {
  sessionTags?: SessionTag[];
};

/**
 * Whether the session's decomposition and Missions 2.0 roles and its tags
 * admit a tool.
 * - Orchestrator sessions: orchestrator tools, no worker tools
 * - Worker sessions: worker tools, no orchestrator tools
 * - Missions 2.0 orchestrators: every Missions 2.0 tool
 * - Missions 2.0 agents: tools allowed by MISSION_V2_TOOL_CALLERS
 * - Missions 2.0 orchestrators also lose ExitSpecMode and the subagent
 *   tools; agents lose ExitSpecMode and the settings tools
 * - Top-level sessions: no shell, file-edit or subagent tools
 * - Normal sessions: none of these
 * - Task tools: only while workstream tasks are on (the live flag), so every
 *   workstream gains them as soon as the flag turns on
 */
export function sessionToolPredicate(
  sessionContext?: SessionToolContext
): (tool: FactoryTool) => boolean {
  const currentTags = sessionContext
    ? sessionContext.sessionTags
    : getSessionService().getCurrentSessionTags();
  const decompSessionType = getDecompSessionTypeFromTags(currentTags);
  const missionV2Identity = getMissionV2SessionTagMetadata(currentTags);
  const isSubagent = hasSubagentSessionTag(currentTags);
  const roleAdmits = (tool: FactoryTool): boolean => {
    switch (decompSessionType) {
      case DecompSessionType.Orchestrator:
        return !WORKER_TOOL_IDS.has(tool.id) && tool.id !== exitSpecModeTool.id;
      case DecompSessionType.Worker:
        return !WORKER_FORBIDDEN_TOOL_IDS.has(tool.id);
      case undefined:
        return (
          !ORCHESTRATOR_TOOL_IDS.has(tool.id) && !WORKER_TOOL_IDS.has(tool.id)
        );
      default:
        return assertNever(decompSessionType);
    }
  };
  return (tool) =>
    roleAdmits(tool) &&
    (!isMissionV2ToolName(tool.llmId) ||
      mayCallMissionV2Tool(tool.llmId, missionV2Identity, currentTags)) &&
    !(isSubagent && SUBAGENT_FORBIDDEN_TOOL_IDS.has(tool.id)) &&
    !(
      missionV2Identity?.kind === MissionV2SessionKind.TopLevel &&
      TOP_LEVEL_FORBIDDEN_TOOL_IDS.has(tool.id)
    ) &&
    !(
      missionV2Identity?.kind === MissionV2SessionKind.Orchestrator &&
      MISSION_V2_ORCHESTRATOR_FORBIDDEN_TOOL_IDS.has(tool.id)
    ) &&
    !(
      missionV2Identity?.kind === MissionV2SessionKind.Agent &&
      MISSION_V2_AGENT_FORBIDDEN_TOOL_IDS.has(tool.id)
    ) &&
    !(
      tool.id === todoWriteTool.id && !isTodoWriteEnabledForSession(currentTags)
    ) &&
    !(
      WORKSTREAM_TASK_TOOL_IDS.has(tool.id) &&
      !getSessionService().getWorkstreamTasks()
    );
}

/** The tools the session's role and tags admit, for the model's catalog. */
function filterDecompTools(
  tools: FactoryTool[],
  sessionContext?: SessionToolContext
): FactoryTool[] {
  const filtered = tools.filter(sessionToolPredicate(sessionContext));
  const currentTags = sessionContext
    ? sessionContext.sessionTags
    : getSessionService().getCurrentSessionTags();
  if (
    getDecompSessionTypeFromTags(currentTags) === DecompSessionType.Orchestrator
  ) {
    logInfo('[Tool] Orchestrator session - filtered tools', {
      filtered: filtered.length,
      orchestratorTools: filtered
        .filter((t) => ORCHESTRATOR_TOOL_IDS.has(t.id))
        .map((t) => t.id),
    });
  }
  return filtered;
}

// Helper function to extract result from generator
async function executeToolGenerator(
  generator: AsyncGenerator<DraftToolFeedback<unknown, unknown>, void, unknown>,
  onUpdate?: (update: unknown) => void
): Promise<ToolExecutionResult> {
  let result: unknown;
  let userValue: string | undefined;
  let whole: string | undefined;
  let llmReminders: string[] | undefined;

  for await (const feedback of generator) {
    if (feedback.type === DraftToolFeedbackType.Update) {
      onUpdate?.(feedback.value);
      continue;
    }

    if (feedback.type === DraftToolFeedbackType.Result) {
      if (feedback.isError) {
        const fallbackError = 'Tool execution failed';
        const llmError =
          typeof feedback.llmError === 'string'
            ? feedback.llmError
            : typeof feedback.userError === 'string'
              ? feedback.userError
              : fallbackError;
        const userError =
          typeof feedback.userError === 'string'
            ? feedback.userError
            : typeof feedback.llmError === 'string'
              ? feedback.llmError
              : fallbackError;
        throw new ToolFeedbackError(
          llmError,
          userError,
          feedback.errorType,
          feedback.value,
          feedback.scriptFailure
        );
      }
      result = feedback.value;
      userValue = feedback.userValue;
      whole = feedback.whole;
      llmReminders = feedback.llmReminders;
    }
  }

  if (result === undefined) {
    throw new MetaError('Tool execution completed without result');
  }

  return { value: result, userValue, whole, llmReminders };
}

/**
 * Whether the model admits a tool. Gate on the spec-aware active model
 * (matching the request's resolved model), so a spec-mode session on an
 * OpenAI spec model exposes ApplyPatch and hides the top-level Edit/Create
 * tools even while the idle main model is non-OpenAI. The model resolves on
 * the first tool a pass checks, so a pass resolves it once and an empty pass
 * never reads it.
 */
function modelToolPredicate(
  modelId: () => string
): (tool: FactoryTool) => boolean {
  let modelContext: ToolModelContext | undefined;
  return (tool) => {
    modelContext ??= resolveToolModelContext(modelId());
    return evaluateToolEnabled(tool, modelContext).enabled;
  };
}

/** The model whose enablement gates a call made with `context`. */
function dispatchModelId(context: ToolExecutionContext | undefined): string {
  return (
    context?.baseDependencies?.topLevelModel?.id ||
    getSessionService().getActiveModel()
  );
}

/**
 * Whether the session's capability policy and exec selection (`--only-tools`)
 * admit the tool with `toolId`. Dispatch re-checks the two halves separately
 * to word each refusal.
 *
 * `allowed` is required so every call site states its own sampling cadence:
 * `selectToolCatalog` passes one sample for the whole synchronous pass, and
 * `getDispatchableTool` takes a fresh one per dispatch. A defaulted live read
 * would let a caller re-resolve the whole policy per tool by omission, which
 * is the shape that made catalog builds grow with the square of the tool count.
 */
function isToolSelectedForExec(
  toolId: string,
  allowed: ReadonlySet<string> | null
): boolean {
  return (
    isToolAvailableUnderChildCapabilityPolicy(toolId) &&
    (!allowed ||
      allowed.has(toolId) ||
      isToolGrantedByConfiguredChildCapability(toolId))
  );
}

function getToolLlmName(tool: FactoryTool): string {
  return tool.llmId || tool.id;
}

function formatToolNameList(toolNames: string[]): string {
  const uniqueNames = [...new Set(toolNames)];
  if (uniqueNames.length === 0) return 'none';
  if (uniqueNames.length === 1) return uniqueNames[0];
  if (uniqueNames.length === 2) {
    return `${uniqueNames[0]} and ${uniqueNames[1]}`;
  }
  return `${uniqueNames.slice(0, -1).join(', ')}, and ${uniqueNames[uniqueNames.length - 1]}`;
}

function getActiveFileToolNames(
  enabledTools: FactoryTool[],
  allowedToolIds: ReadonlySet<string> | null
): string[] {
  return enabledTools
    .filter((tool) => FILE_EDIT_TOOL_IDS.has(tool.id))
    .filter((tool) => !allowedToolIds || allowedToolIds.has(tool.id))
    .map(getToolLlmName);
}

function getFileToolGuidance(
  enabledTools: FactoryTool[],
  allowedToolIds: ReadonlySet<string> | null
): string {
  const activeFileToolNames = getActiveFileToolNames(
    enabledTools,
    allowedToolIds
  );
  if (activeFileToolNames.length === 0) {
    return 'No file-modification tool is available in this session.';
  }
  return `For file changes, use ${formatToolNameList(activeFileToolNames)}.`;
}

function getUnavailableToolErrorMessage({
  toolName,
  registeredTool,
  enabledTools,
  allowedToolIds,
}: {
  toolName: string;
  registeredTool?: FactoryTool;
  enabledTools: FactoryTool[];
  allowedToolIds: ReadonlySet<string> | null;
}): string {
  const isFileTool =
    LEGACY_FILE_TOOL_NAMES.has(toolName) ||
    (registeredTool ? FILE_EDIT_TOOL_IDS.has(registeredTool.id) : false);
  const guidance = isFileTool
    ? ` ${getFileToolGuidance(enabledTools, allowedToolIds)}`
    : ' Use one of the tools listed in the current tool instructions.';

  if (registeredTool) {
    return `Tool ${toolName} is registered but is not available for the active model or session.${guidance}`;
  }

  if (LEGACY_FILE_TOOL_NAMES.has(toolName)) {
    return `Tool ${toolName} is not available in this session.${guidance}`;
  }

  return `Unknown tool: ${toolName}.${guidance}`;
}

function getToolNotPermittedErrorMessage({
  toolName,
  enabledTools,
  allowedToolIds,
}: {
  toolName: string;
  enabledTools: FactoryTool[];
  allowedToolIds: ReadonlySet<string>;
}): string {
  const allowedToolNames = enabledTools
    .filter((tool) => allowedToolIds.has(tool.id))
    .map(getToolLlmName);
  return `Tool ${toolName} is not permitted in this exec session. Available tools: ${formatToolNameList(allowedToolNames)}.`;
}

/**
 * Drop the model-declared `riskLevel` when a hook rewrote the Execute command,
 * so confirmation re-derives risk from the new command instead of trusting a
 * label that described the original (a hook could otherwise pass off e.g.
 * `rm -rf ~/x` under a stale `low`). Skipped when the hook is configured with
 * `preserveRiskLevel`: the user is vouching that its rewrite does not change
 * what the command does, and hooks can already auto-approve outright via
 * `permissionDecision: 'allow'`, so this grants nothing new. `toolName` here
 * is the LLM tool name, so only `TOOL_LLM_ID_EXECUTE` reaches this path (never
 * the `execute-cli` id).
 */
function discardStaleRiskLabelForModifiedExecute(
  toolName: string,
  originalInput: Record<string, unknown>,
  modifiedInput: Record<string, unknown>
): Record<string, unknown> {
  if (toolName !== TOOL_LLM_ID_EXECUTE) {
    return modifiedInput;
  }
  if (modifiedInput.command === originalInput.command) {
    return modifiedInput;
  }
  if (
    !EXECUTE_RISK_PARAM_KEYS.some((key) => key in modifiedInput) &&
    !('riskLevelReason' in modifiedInput)
  ) {
    return modifiedInput;
  }
  const sanitized = { ...modifiedInput };
  for (const key of EXECUTE_RISK_PARAM_KEYS) {
    delete sanitized[key];
  }
  delete sanitized.riskLevelReason;
  return sanitized;
}

interface ToolSandboxViolationParams {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The registration dispatch resolved for `toolName`. */
  tool: FactoryTool;
  cwd: string;
}

/** Sandbox violations of a call against the registration that will run it. */
export function getToolSandboxViolations({
  toolName,
  toolInput,
  tool,
  cwd,
}: ToolSandboxViolationParams) {
  const airgap = checkHackbotAirgapViolations(toolName, toolInput, tool, cwd);
  if (airgap.length > 0) return airgap;
  return checkSandboxViolationsForTool(toolName, toolInput, tool, { cwd });
}

/**
 * Whether the session exposes this tool only inside Script, which makes a
 * direct call to it one the model should have made through Script.
 */
export function isScriptOnlyTool(toolName: string): boolean {
  return !isToolNameAvailableOnExecutionSurface({
    toolName,
    surface: ToolExecutionSurface.Direct,
    policy: getToolExecutionSurfacePolicy(),
  });
}

async function enforceSandboxForHookModifiedInput(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  context?: ToolExecutionContext
): Promise<string[]> {
  const violations = getToolSandboxViolations({
    toolName,
    toolInput,
    tool,
    cwd:
      context?.baseDependencies?.workingDirectoryFullPath ??
      getAgentWorkingDirectory(),
  });
  if (violations.length === 0) return [];

  const access = await requestToolSandboxAccess({
    toolUseId: context?.toolCallId ?? `hook-modified-${toolName}`,
    toolName,
    toolInput,
    violations,
    requestPermissionFn: context?.requestPermissionFn,
    abortSignal: context?.abortSignal,
  });
  if (access.respondedBy) context?.onRespondedBy?.(access.respondedBy);
  if (!access.allowed) {
    throw new ToolExecutionControlError(access.message);
  }
  return access.scopedReadPaths;
}

/**
 * The call's read grants plus any approved for its hook-rewritten input,
 * which the call runs with instead of the input the first grants covered.
 */
function mergeSandboxScopedReadPaths(
  callGrants: string[] | undefined,
  rewriteGrants: string[] | undefined
): string[] | undefined {
  if (!rewriteGrants?.length) return callGrants;
  return [...new Set([...(callGrants ?? []), ...rewriteGrants])];
}

/**
 * Whether the current exec tool restriction could ever admit a connector tool.
 * Restricted turns (e.g. subagents) whose restrict list names no
 * connector-shaped identifier skip the cold-cache connector fetch for tools
 * the allowlist would filter out anyway.
 */
export function execSelectionMayIncludeConnectorTools(): boolean {
  const restrictToolIds = getSessionService().getRestrictToolIds();
  if (restrictToolIds.length === 0) return true;
  return restrictToolIds.some(mayReferenceConnectorTool);
}

/**
 * Reconcile the registry's dynamic tools (the editor's catalog and the
 * session's connector tools) with what is actually connected right now.
 *
 * Connector half:
 * and record whether the resulting catalog can be trusted to be complete. A
 * `null` fetch means connectivity is unknown (cold fetch failed / pending),
 * not known-empty, so the already-registered connector tools are kept; when
 * nothing is registered to fall back on, the turn's catalog is blind and its
 * connector portion must not be read as a removal.
 *
 * Inside a turn an unknown selection is prepared again before it is read:
 * a cold fetch that failed at the turn's start would otherwise stay failed
 * for every request of a long single-turn run, however many tool rounds it
 * spans. The preparation is idempotent while the selection stands, so this
 * only costs a request once the catalog owner's cooldown allows one.
 */
async function syncDynamicToolRegistry(
  sessionId: string | null | undefined,
  turnId: string | undefined
): Promise<void> {
  // The editor's catalog is not served by the connector gateway: it belongs to
  // whichever editor is attached to this process right now. Reconciling it in
  // the same place keeps one call site owning every registration that comes
  // and goes with a remote surface.
  reconcileIdeTools(getAgentIdeClient() ?? undefined);
  if (!isUnifiedToolGatewayActive()) {
    reconcileConnectorTools([], sessionId);
    setConnectorConnectivityUnknown(sessionId, false);
    return;
  }

  if (!execSelectionMayIncludeConnectorTools()) {
    setConnectorConnectivityUnknown(sessionId, false);
    return;
  }

  let freshConnectorTools = getConnectedConnectorTools();
  if (freshConnectorTools === null && sessionId && turnId !== undefined) {
    await prepareConnectorToolsForTurn({ sessionId, turnId });
    freshConnectorTools = getConnectedConnectorTools();
  }
  if (freshConnectorTools === null) {
    setConnectorConnectivityUnknown(sessionId, !hasRegisteredConnectorTools());
    return;
  }

  reconcileConnectorTools(freshConnectorTools, sessionId);
  setConnectorConnectivityUnknown(sessionId, false);
}

/**
 * Prefer a custom model's capability family over its transport for guidance.
 * Without a profile, retain the declared transport; resolution failures keep
 * the default (non-OpenAI) guidance.
 */
function isModelOpenAI(modelId: string): boolean {
  try {
    const customModel = findCustomModel(
      modelId,
      getSettingsService().getCustomModels()
    );
    const capabilityId =
      customModel && resolveCustomModelCapabilityId(customModel);
    if (capabilityId && isRegisteredModelId(capabilityId)) {
      return getModel(capabilityId).provider === ModelProvider.OPENAI;
    }
    return getTuiModelConfig(modelId).modelProvider === ModelProvider.OPENAI;
  } catch {
    return false;
  }
}

/**
 * What the AskUser description tells the model the user sees.
 * Reads only session-stable inputs (the pin and the model), never the route,
 * which can rotate within a turn and would change the tool catalog.
 */
function getAskUserQuestionsVisibility(
  modelId: string
): Parameters<typeof getAskUserQuestionsDescription>[0] {
  if (getSessionService().getThinkingDisplay() !== ThinkingDisplay.Updates) {
    return 'reasoningSummaries';
  }
  // BYOK endpoints are never asked for progress updates (see sendMessage).
  const isCustom = getTuiModelConfig(modelId).isCustom === true;
  return !isCustom && claudeModelSupportsThinkingDisplayUpdates(modelId)
    ? 'progressUpdates'
    : 'textOnly';
}

// Sessions whose installed-skill inventory has already been counted. The
// toolset is rebuilt on every LLM send, so an undeduped emission would turn
// droid.skill.installed into LLM_calls x installed_skills. Capped on the
// shared per-session bound: a daemon that runs for weeks must not retain one
// entry per session it ever served. Insertion order makes the first Set entry
// the oldest; evicting it means a session older than the cap can re-report,
// which overcounts rather than leaks.
const sessionsWithReportedInstalledSkills = new Set<string>();
const PROCESS_SCOPED_SKILL_REPORT_KEY = '__process__';

/**
 * Emit one `droid.skill.installed` increment per non-builtin skill, the first
 * time a session builds its toolset. Headless paths with no session id share a
 * single process-scoped key so they report once per process.
 */
function reportInstalledSkillsOncePerSession(
  skills: Skill[],
  sessionId: string | null | undefined
): void {
  const reportKey = sessionId ?? PROCESS_SCOPED_SKILL_REPORT_KEY;
  if (sessionsWithReportedInstalledSkills.has(reportKey)) return;
  if (sessionsWithReportedInstalledSkills.size >= MAX_TRACKED_SESSION_ENTRIES) {
    const oldest = sessionsWithReportedInstalledSkills.values().next().value;
    if (oldest !== undefined) {
      sessionsWithReportedInstalledSkills.delete(oldest);
    }
  }
  sessionsWithReportedInstalledSkills.add(reportKey);

  for (const skill of skills) {
    if (skill.location === SkillLocation.Builtin) continue;
    CustomerMetrics.addToCounter(MetricName.SKILL_INSTALLED, 1, {
      [AttributeName.SKILL_NAME]: sanitizeSkillName(skill.metadata.name),
      [AttributeName.SKILL_LOCATION]: skill.location,
    });
  }
}

/** Clears the per-session installed-skill report guard. */
export function _resetInstalledSkillReportingForTests(): void {
  sessionsWithReportedInstalledSkills.clear();
}

// Execute's riskLevel drives the impact-based confirmation
// branch. That branch is bypassed entirely only while the session skips
// confirmations, so the reduced Execute schema (no risk fields) is sent
// only then. High-autonomy and mission sessions still receive the fields: even
// though the classification does not gate there, it keeps the model reasoning
// about risk before autonomous execution.

/**
 * Whether the Execute input schema advertised to the model carries the risk
 * params. Single owner of the condition behind the minimal-schema swap in
 * `generateToolsFromRegistry`, so the swap and the missing-params denial in
 * `findExecuteRiskParamsProblem` cannot drift apart.
 */
function advertisedExecuteSchemaIncludesRiskParams(): boolean {
  return !getSessionService().skipsConfirmations();
}

/**
 * A /btw side chat request replaying its main session's tools advertises
 * main's Execute schema, which follows main's confirmation setting, not this
 * one: as a top-level tool, or in Script-only mode as Script's nested
 * declaration. A request that rebuilt its tools (another model) advertised
 * this one.
 */
function sentExecuteSchemaIncludesRiskParams(): boolean {
  const sessionService = getSessionService();
  const requestPinModelId = getTurnToolContext()?.requestPrefixPinModelId;
  const pinModelId =
    requestPinModelId === undefined
      ? resolveActiveModel(sessionService)
      : requestPinModelId;
  const pinnedTools =
    isSideChatSession() && pinModelId !== null
      ? sessionService.getRequestPrefixPin(
          pinModelId,
          getEffectiveToolExecutionMode()
        )?.tools.tools
      : undefined;
  const pinnedExecute = pinnedTools?.find(
    (tool) => tool.name === TOOL_LLM_ID_EXECUTE
  );
  if (pinnedExecute) {
    const properties = pinnedExecute.input_schema.properties;
    return (
      typeof properties === 'object' &&
      properties !== null &&
      EXECUTE_RISK_PARAM_KEYS.every((key) => key in properties)
    );
  }
  const pinnedScriptDescription = pinnedTools?.find(
    (tool) => tool.name === scriptCliTool.llmId
  )?.description;
  return (
    (pinnedScriptDescription === undefined
      ? undefined
      : nestedToolInputDeclaresFields(
          pinnedScriptDescription,
          TOOL_LLM_ID_EXECUTE,
          EXECUTE_RISK_PARAM_KEYS
        )) ?? advertisedExecuteSchemaIncludesRiskParams()
  );
}

/**
 * Join the canonical single-flight TUI hydration before a registry read. The
 * hydrator is imported lazily so this consumer states its dependency without
 * pulling `@/tools/tui` into the eager import graph.
 */
async function ensureTuiToolCatalogReady(): Promise<void> {
  const { ensureTuiToolsReady } = await import('@/tools/tui');
  await ensureTuiToolsReady();
}

interface ToolCatalogOptions {
  toolOverrides?: ToolOverrides;
  sessionId?: string | null;
  /** Resolve model-specific availability without requiring an active session. */
  activeModelId?: string;
}

const TOOL_ID_LIST_SEPARATOR = '\u0000';

function isQueuedAskUserOfferedForCatalog(
  options: ToolCatalogOptions | undefined
): boolean {
  return isQueuedAskUserOffered(
    options?.sessionId ?? getSessionService().getCurrentSessionId()
  );
}

/**
 * Every agent of the session's workstream runs on this machine, because its
 * shared folder is a directory here, so SpawnAgent offers no target. A
 * top-level session's agents also all run here while its machine list names
 * no other machine.
 */
function isOneMachineWorkstreamForCatalog(
  options: ToolCatalogOptions | undefined
): boolean {
  const sessionService = getSessionService();
  const sessionId = options?.sessionId ?? sessionService.getCurrentSessionId();
  const tags = sessionService.getCurrentSessionTags();
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    identity?.kind === MissionV2SessionKind.TopLevel &&
    !hasSelectableMissionMachines(identity.machines)
  ) {
    return true;
  }
  return (
    !!sessionId &&
    getSpaceSyncService().isOneMachineOrchestrator(sessionId, tags)
  );
}

/** What the session's SpawnAgent asks of `taskId`, as its executor decides it. */
function getSpawnAgentTaskIdModeForCatalog(
  options: ToolCatalogOptions | undefined
): SpawnAgentTaskIdMode {
  const sessionService = getSessionService();
  const sessionId = options?.sessionId ?? sessionService.getCurrentSessionId();
  return sessionId
    ? getSpawnAgentTaskIdMode(sessionId, sessionService.getCurrentSessionTags())
    : SpawnAgentTaskIdMode.Off;
}

function captureToolCatalogInputs(
  options: ToolCatalogOptions | undefined,
  validSkills: Skill[],
  hasCustomDroids: boolean
): ToolCatalogInputs {
  const sessionService = getSessionService();
  const execRuntimeConfig = getExecRuntimeConfig();
  const settingsService = getSettingsService();
  const allowed = execRuntimeConfig.getAllowedToolIds();
  return {
    registryGeneration: getTUIToolRegistry().generation,
    toolExecutionMode: getToolExecutionSurfacePolicy().mode,
    sessionId: options?.sessionId ?? undefined,
    activeModelId: sessionService.getActiveModel(),
    useOpenAIDelegationGuidance: isModelOpenAI(
      options?.activeModelId ?? sessionService.getActiveModel()
    ),
    displayActiveModelId: sessionService.getDisplayActiveModel(),
    effectiveRouterModelId:
      sessionService.getEffectiveFactoryRouterModel()?.modelId,
    specMode: sessionService.isSpecMode(),
    missionMode: sessionService.isMissionMode(),
    fusionActive: isFusionActive(sessionService),
    fusionHelper: isFusionHelperContext(sessionService),
    sessionTags: JSON.stringify(sessionService.getCurrentSessionTags() ?? []),
    hasCustomDroids,
    enabledToolIds: sessionService
      .getEnabledToolIds()
      .join(TOOL_ID_LIST_SEPARATOR),
    restrictToolIds: sessionService
      .getRestrictToolIds()
      .join(TOOL_ID_LIST_SEPARATOR),
    allowedToolIds: allowed
      ? [...allowed].sort().join(TOOL_ID_LIST_SEPARATOR)
      : undefined,
    structuredOutputFormat:
      execRuntimeConfig.getStructuredOutputFormat() ?? undefined,
    principalKind: getCachedPrincipalKind(),
    unifiedToolGateway: isUnifiedToolGatewayActive(),
    includeCoAuthoredByDroid: settingsService.getIncludeCoAuthoredByDroid(),
    webSearchDisabled: settingsService.isWebSearchDisabled(),
    imageGenerationModelIds: settingsService
      .getImageGenerationModelIds()
      .join(TOOL_ID_LIST_SEPARATOR),
    svgAuthorModelId: resolveSvgAuthorModelId(),
    useParallelSearchApi: getFlag(FactoryFeatureFlags.UseParallelSearchApi),
    useYouKnowledgeSearch: getFlag(FactoryFeatureFlags.UseYouKnowledgeSearch),
    executeBackgroundCompletionWake: getFlag(
      FactoryFeatureFlags.ExecuteBackgroundCompletionWake
    ),
    advertiseExecuteRiskParams: advertisedExecuteSchemaIncludesRiskParams(),
    searchToolsRolledIntoExecute: areSearchToolsRolledIntoExecute(),
    hasModelInvocableSkills: getModelInvocableSkills(validSkills).length > 0,
    thinkingDisplay: sessionService.getThinkingDisplay(),
    workstreamTasks: sessionService.getWorkstreamTasks(),
    spawnAgentTaskIdMode: getSpawnAgentTaskIdModeForCatalog(options),
    workstreamsAutoresearch: getFlag(
      FactoryFeatureFlags.WorkstreamsAutoresearch
    ),
    queuedAskUserOffered: isQueuedAskUserOfferedForCatalog(options),
    oneMachineWorkstream: isOneMachineWorkstreamForCatalog(options),
  };
}

function sameToolCatalogInputs(
  previous: ToolCatalogInputs,
  next: ToolCatalogInputs
): boolean {
  return (Object.keys(next) as (keyof ToolCatalogInputs)[]).every(
    (field) => previous[field] === next[field]
  );
}

/**
 * Whether a catalog request can be served from the turn memo. Overrides and
 * caller-supplied models describe a different catalog than the turn's own, so
 * they always build read-through.
 */
function isTurnCatalogRequest(
  options: ToolCatalogOptions | undefined
): boolean {
  return (
    options?.toolOverrides === undefined && options?.activeModelId === undefined
  );
}

function selectToolCatalog(
  options: ToolCatalogOptions | undefined,
  validSkills: Skill[]
) {
  const activeModelId =
    options?.activeModelId ?? getSessionService().getActiveModel();
  const tools = getTUIToolRegistry().getAllTools();

  let filteredTools = tools.filter(modelToolPredicate(() => activeModelId));
  if (filteredTools.length > 0) {
    // A live exec provider resolves the whole policy on every read; the
    // selection is synchronous, so one read serves every tool in it.
    const allowed = getExecRuntimeConfig().getAllowedToolIds();
    filteredTools = filteredTools.filter((tool) =>
      isToolSelectedForExec(tool.id, allowed)
    );
  }

  // `validSkills` merges built-in skills (by decomposition session type) with
  // filesystem skills and excludes dynamically discovered ones: only the
  // stable set decides whether the Skill tool is exposed, while dynamic
  // skills are announced through Read reminders.
  const modelInvocableSkills = getModelInvocableSkills(validSkills);

  // Filter out Skill tool if no model-invocable skills are available
  if (modelInvocableSkills.length === 0) {
    filteredTools = filteredTools.filter((t) => t.id !== skillTool.id);
  }

  // Gate orchestrator/worker tools based on session type
  filteredTools = filterDecompTools(filteredTools);

  // Connector priority: drop MCP tools a connected connector already covers so
  // each service+capability appears once (no-op when no connectors are present).
  filteredTools = filterMcpToolsCoveredByConnectors(filteredTools);

  // Search tools are rolled into Execute. Sessions without Execute (e.g. the
  // read-only explorer subagent) lose them too, matching the evaluated setup,
  // except a top-level session: reading is its job and it never gets Execute.
  const searchToolsRolledIntoExecute =
    areSearchToolsRolledIntoExecute() &&
    getMissionV2SessionTagMetadata(getSessionService().getCurrentSessionTags())
      ?.kind !== MissionV2SessionKind.TopLevel;
  if (searchToolsRolledIntoExecute) {
    filteredTools = filteredTools.filter(
      (t) => !SEARCH_TOOL_IDS_ROLLED_INTO_EXECUTE.has(t.id)
    );
  }

  return {
    filteredTools,
    modelInvocableSkills,
    activeModelId,
    searchToolsRolledIntoExecute,
  };
}

// Script declarations cut parameter docs past 320 characters, so the whole
// rule has to fit inside that cap.
const FUSION_LEAD_TIME_LIMIT_DESCRIPTION =
  'Minutes, enforced by the harness, which warns the subagent in the last quarter and asks for its report at the limit. Set a few minutes for a job that ends on its own output, or a bit above measured time for a required run that reports nothing until it ends.';

const FUSION_TASK_PROMPT_DESCRIPTION =
  'What to do and when to stop and report. A `worker` already has this conversation; other subagent types need a self-contained handoff with the goal, context, constraints and expected output.';

// Fusion picks a worker's model by its own rule (getFusionHelperSelection),
// so the generic tier description would misstate what a tier changes.
const FUSION_TASK_COMPLEXITY_DESCRIPTION =
  "Optional complexity tier. A built-in subagent runs on this session's worker model at every tier, unless settings route that tier to its own model. Ignored for custom subagents, which run on their configured model and reasoning effort, or on this session's when they inherit.";

/**
 * The Task input schema without `time_limit_minutes`, which only a Fusion
 * session uses; every other property keeps its place.
 */
function withoutTaskTimeLimit(
  inputSchema: FactoryTool['inputSchema']
): FactoryTool['inputSchema'] {
  // Registry stand-ins in tests can omit `properties` despite the type.
  const current: Record<string, unknown> | undefined = inputSchema.properties;
  if (!current || !('time_limit_minutes' in current)) return inputSchema;
  const { time_limit_minutes: _timeLimit, ...properties } = current;
  return { ...inputSchema, properties };
}

/** The schema with a `threadId` naming the thread a call belongs in. */
function withThreadId(
  inputSchema: FactoryTool['inputSchema'],
  description: string
): FactoryTool['inputSchema'] {
  return {
    ...inputSchema,
    properties: {
      ...inputSchema.properties,
      threadId: { type: 'string', description },
    },
  };
}

function buildToolCatalog(
  options: ToolCatalogOptions | undefined,
  validSkills: Skill[],
  hasCustomDroids: boolean,
  selection: ReturnType<typeof selectToolCatalog>,
  inputs: ToolCatalogInputs,
  runtimeShell?: Awaited<ReturnType<typeof getRuntimeShell>>
): CatalogToolDescriptor[] {
  const {
    filteredTools,
    modelInvocableSkills,
    activeModelId,
    searchToolsRolledIntoExecute,
  } = selection;
  const toolOverrides = options?.toolOverrides;
  Metrics.addToCounter(Metric.SKILL_LOADED_COUNT, modelInvocableSkills.length, {
    context: 'tool_registry',
  });
  reportInstalledSkillsOncePerSession(validSkills, options?.sessionId);

  const includeCoAuthoredByDroid =
    getSettingsService().getIncludeCoAuthoredByDroid();

  const useParallelSearchApi = getFlag(
    FactoryFeatureFlags.UseParallelSearchApi
  );
  const useYouKnowledgeSearch = getFlag(
    FactoryFeatureFlags.UseYouKnowledgeSearch
  );
  let webSearchProvider: 'parallel' | 'you' = 'you';
  let webSearchInputSchema: FactoryTool['inputSchema'] = useYouKnowledgeSearch
    ? youWebSearchToolInputJsonSchema
    : youWebSearchToolWithoutKnowledgeInputJsonSchema;
  if (useParallelSearchApi) {
    webSearchProvider = 'parallel';
    webSearchInputSchema = parallelWebSearchToolInputJsonSchema;
  }

  // OpenAI models get Codex-style conservative subagent triggering guidance,
  // with a few restraint checks inspired by Claude Code.
  // Guidance follows the model's behavior identity, so a BYOK model mapped to
  // a GPT model gets the GPT guidance whatever transport it uses.
  const behaviorModelId = resolveEffectiveModelId(
    activeModelId,
    getSettingsService().getCustomModels()
  );
  const useOpenAIDelegationGuidance = inputs.useOpenAIDelegationGuidance;
  const fusionActive = isFusionActive(getSessionService());
  const fusionContext =
    fusionActive || isFusionHelperContext(getSessionService());

  const sessionService = getSessionService();
  const sessionTags = sessionService.getCurrentSessionTags();
  // Subagents keep UpgradeSessionModel (router-scoped), but root-focused
  // delegation guidance is dropped because Task children are leaves.
  const isSubagentSession = hasSubagentSessionTag(sessionTags);
  const airgapped = isHackbotAirgapSession();
  const queuedAskUserOffered = isQueuedAskUserOfferedForCatalog(options);
  // An orchestrator that reaches the human through MessageUser posts in
  // threads, so its questions and file requests take threadId too.
  const threadPosting = isMissionV2ToolMessagingOn(
    getMissionV2SessionTagMetadata(sessionTags)
  );
  const baseDescriptors = filteredTools.map((tool) => {
    // Build dynamic description for tools that need runtime values
    let { description } = tool;
    let inputSchema = tool.inputSchema;
    if (tool.id === skillTool.id && modelInvocableSkills.length > 0) {
      description = getStableSkillToolDescription();
    } else if (tool.id === executeCliTool.id) {
      const enableBackgroundCompletionWake = getFlag(
        FactoryFeatureFlags.ExecuteBackgroundCompletionWake
      );
      const pushIsMedium = getFlag(FactoryFeatureFlags.ExecutePushMediumRisk);
      description = getExecuteCliDescription({
        includeCoAuthoredByDroid,
        runtimeShell: runtimeShell?.kind,
        enableBackgroundCompletionWake,
        pushIsMedium,
      });
      if (!advertisedExecuteSchemaIncludesRiskParams()) {
        inputSchema = executeCliMinimalInputJsonSchema;
      } else if (pushIsMedium && inputSchema.properties?.riskLevel) {
        inputSchema = {
          ...inputSchema,
          properties: {
            ...inputSchema.properties,
            riskLevel: {
              ...inputSchema.properties.riskLevel,
              description: getExecuteRiskLevelDescription({ pushIsMedium }),
            },
          },
        };
      }
      if (enableBackgroundCompletionWake) {
        inputSchema = {
          ...inputSchema,
          properties: {
            ...inputSchema.properties,
            fireAndForget: {
              description:
                'Run the command in the background and return its PID and log path immediately. Finite commands deliver their result automatically on exit; do not poll. Stop long-running processes by PID when done.',
              type: 'boolean',
              default: false,
            },
          },
        };
      }
    } else if (
      tool.id === fetchUrlTool.id &&
      getCustomerPremOrigin(getRuntimeAuthConfig())
    ) {
      description = getFetchUrlDescription(true);
    } else if (tool.id === webSearchTool.id) {
      description = getWebSearchDescription({
        provider: webSearchProvider,
        includeKnowledge: useYouKnowledgeSearch && !useParallelSearchApi,
        // The guidance routes between WebSearch and FetchUrl, so it is sent
        // only when both are in this catalog.
        includeToolSelectionGuidance:
          usesWebSearchToolSelectionGuidance(behaviorModelId) &&
          filteredTools.some((t) => t.id === fetchUrlTool.id),
      });
      inputSchema = webSearchInputSchema;
    } else if (
      tool.llmId === droidCommandLlmId(loopCommandNames.create) &&
      filteredTools.some((t) => t.id === createAutomationCliTool.id)
    ) {
      // The sentence routes work to CreateAutomation: sent only beside it.
      description = description.replace(
        SESSION_LOOP_USE,
        `${SESSION_LOOP_USE}. ${INDEPENDENT_WORK_USE}`
      );
    } else if (tool.id === generateImageTool.id) {
      const offered = new Set(
        getSettingsService()
          .getImageGenerationModels()
          .flatMap((row) => row.config.controls ?? [])
      );
      // SVG output also needs an allowed OpenAI author, so a catalog without
      // one must not offer a type the executor would refuse.
      if (offered.has('svg') && !resolveSvgAuthorModelId()) {
        offered.delete('svg');
      }
      description = getGenerateImageDescription(offered);
      inputSchema = getGenerateImageInputJsonSchema(offered);
    } else if (tool.id === taskCliTool.id) {
      description = composeTaskToolDescription({
        sessionTags,
        missionMode: sessionService.isMissionMode(),
        hasCustomDroids,
        useOpenAIDelegationGuidance,
        fusion: fusionActive,
      });
      if (fusionActive) {
        inputSchema = {
          ...inputSchema,
          properties: {
            ...inputSchema.properties,
            prompt: {
              ...(inputSchema.properties?.prompt as object | undefined),
              description: FUSION_TASK_PROMPT_DESCRIPTION,
            },
            ...(inputSchema.properties?.complexity
              ? {
                  complexity: {
                    ...(inputSchema.properties.complexity as object),
                    description: FUSION_TASK_COMPLEXITY_DESCRIPTION,
                  },
                }
              : {}),
            ...(inputSchema.properties?.time_limit_minutes
              ? {
                  time_limit_minutes: {
                    ...(inputSchema.properties.time_limit_minutes as object),
                    description: FUSION_LEAD_TIME_LIMIT_DESCRIPTION,
                  },
                }
              : {}),
          },
        };
      }
    } else if (tool.id === todoWriteTool.id && searchToolsRolledIntoExecute) {
      description = description.replace(
        TODO_WRITE_ACTION_TOOLS,
        TODO_WRITE_ACTION_TOOLS_SEARCH_IN_EXECUTE
      );
    } else if (tool.id === upgradeSessionModelCliTool.id && isSubagentSession) {
      description = UPGRADE_SESSION_MODEL_SUBAGENT_DESCRIPTION;
    } else if (tool.id === spawnAgentTool.id) {
      const oneMachine = inputs.oneMachineWorkstream;
      const taskId = inputs.spawnAgentTaskIdMode !== SpawnAgentTaskIdMode.Off;
      const topLevel =
        getMissionV2SessionKind(sessionTags) === MissionV2SessionKind.TopLevel;
      if (topLevel) {
        description = oneMachine
          ? SPAWN_AGENT_TOP_LEVEL_DESCRIPTION
          : SPAWN_AGENT_TOP_LEVEL_MACHINES_DESCRIPTION;
      } else if (oneMachine) {
        description = SPAWN_AGENT_ONE_MACHINE_DESCRIPTION;
      }
      if (inputs.spawnAgentTaskIdMode === SpawnAgentTaskIdMode.Required) {
        description = `${description}\n\n${SPAWN_AGENT_TASK_REQUIRED_PARAGRAPH}`;
      }
      if (oneMachine || taskId) {
        inputSchema = getSpawnAgentInputJsonSchema({
          oneMachine,
          taskId,
          topLevel,
        });
      }
    } else if (
      (tool.id === renameAgentTool.id || tool.id === archiveAgentTool.id) &&
      getMissionV2SessionKind(sessionTags) === MissionV2SessionKind.TopLevel
    ) {
      description =
        tool.id === renameAgentTool.id
          ? RENAME_AGENT_TOP_LEVEL_DESCRIPTION
          : ARCHIVE_AGENT_TOP_LEVEL_DESCRIPTION;
    } else if (tool.id === sendMessageTool.id) {
      const missionKind = getMissionV2SessionKind(sessionTags);
      if (missionKind === MissionV2SessionKind.Agent) {
        description = SEND_MESSAGE_AGENT_DESCRIPTION;
      } else if (
        inputs.workstreamTasks &&
        missionKind === MissionV2SessionKind.Orchestrator
      ) {
        inputSchema = getSendMessageOrchestratorInputJsonSchema();
      }
    } else if (
      tool.id === setPrAutofixTool.id &&
      getMissionV2SessionKind(sessionTags) === MissionV2SessionKind.Agent
    ) {
      description = SET_PR_AUTOFIX_AGENT_DESCRIPTION;
    } else if (
      tool.id === createTaskTool.id &&
      inputs.workstreamsAutoresearch
    ) {
      inputSchema = getCreateTaskExperimentInputJsonSchema();
    } else if (
      tool.id === updateTaskTool.id &&
      inputs.workstreamsAutoresearch
    ) {
      description = UPDATE_TASK_EXPERIMENT_DESCRIPTION;
      inputSchema = getUpdateTaskExperimentInputJsonSchema();
    } else if (tool.id === askUserTool.id) {
      // Sessions without a pin keep the tool's own description.
      if (getSessionService().getThinkingDisplay() !== undefined) {
        description = getAskUserQuestionsDescription(
          getAskUserQuestionsVisibility(activeModelId)
        );
      }
      if (queuedAskUserOffered) {
        description = `${description}${ASK_USER_QUEUED_QUESTIONS_SECTION}`;
      }
      if (threadPosting) {
        description = `${description}${ASK_USER_THREAD_POSTING_SECTION}`;
        inputSchema = withThreadId(
          inputSchema,
          ASK_USER_THREAD_POSTING_THREAD_ID_DESCRIPTION
        );
      }
    } else if (tool.id === requestAttentionTool.id && threadPosting) {
      description = `${description}${REQUEST_ATTENTION_THREAD_POSTING_SECTION}`;
      inputSchema = withThreadId(
        inputSchema,
        REQUEST_ATTENTION_THREAD_POSTING_THREAD_ID_DESCRIPTION
      );
    }
    if (tool.id === taskCliTool.id && !fusionContext) {
      inputSchema = withoutTaskTimeLimit(inputSchema);
    }

    const name = getToolLlmName(tool);
    const override = toolOverrides?.[name];
    return {
      spec: {
        name, // TODO(leo): Support overriding the tool name for experiments.
        description:
          typeof override?.description === 'string'
            ? override.description
            : description,
        input_schema: override?.input_schema ?? inputSchema,
      },
      selector: exactSelector(tool),
      ...(staysDeferred(tool, airgapped) ? { deferred: true } : {}),
      ...(tool.mcpIdentity ? { mcpIdentity: { ...tool.mcpIdentity } } : {}),
      sideEffects: tool.sideEffects,
      scriptPath: tool.scriptPath,
    };
  });

  return baseDescriptors;
}

/**
 * Generate the turn's tool catalog in LLM-agnostic format.
 *
 * Inside an open turn the catalog is built once and served from the turn
 * context until one of its {@link ToolCatalogInputs} changes (a registry
 * mutation, the router resolving a concrete model, a tool-selection change);
 * skills come from the turn's single resolution. Outside a turn every call
 * builds read-through, as do requests with overrides or a caller-supplied
 * model.
 */
export async function generateToolsFromRegistry(
  options?: ToolCatalogOptions
): Promise<CatalogToolDescriptor[]> {
  await ensureTuiToolCatalogReady();

  const turnContext = getTurnToolContext();
  const context = isTurnCatalogRequest(options) ? turnContext : undefined;
  const validSkills = await loadTurnSkills();
  await syncDynamicToolRegistry(options?.sessionId, turnContext?.turnId);
  const hasCustomDroids = await hasCustomDroidsForSession(
    getSessionService().getCurrentSessionTags()
  );
  let inputs = captureToolCatalogInputs(options, validSkills, hasCustomDroids);
  if (
    context?.catalog &&
    sameToolCatalogInputs(context.catalog.inputs, inputs)
  ) {
    return context.catalog.descriptors;
  }
  let selection = selectToolCatalog(options, validSkills);
  let runtimeShell: Awaited<ReturnType<typeof getRuntimeShell>> | undefined;
  if (selection.filteredTools.some((tool) => tool.id === executeCliTool.id)) {
    runtimeShell = await getRuntimeShell();
    // Detection can yield while the registry or selection changes. Refresh
    // both before building, but the resolved process shell needs no retry.
    await syncDynamicToolRegistry(options?.sessionId, turnContext?.turnId);
    inputs = captureToolCatalogInputs(options, validSkills, hasCustomDroids);
    if (
      context?.catalog &&
      sameToolCatalogInputs(context.catalog.inputs, inputs)
    ) {
      return context.catalog.descriptors;
    }
    selection = selectToolCatalog(options, validSkills);
  }
  const descriptors = buildToolCatalog(
    options,
    validSkills,
    hasCustomDroids,
    selection,
    inputs,
    runtimeShell
  );
  if (context) context.catalog = { inputs, descriptors };
  return descriptors;
}

/** Joins the connector catalog when the session's selection can reach connector tools. */
async function joinConnectorCatalog(): Promise<void> {
  if (isUnifiedToolGatewayActive() && execSelectionMayIncludeConnectorTools()) {
    await prewarmConnectorToolsCache();
  }
}

/** Which tool names the model can call: the turn's catalog reaches them, directly or through Script. */
async function getModelCallablePredicate(
  sessionId: string | null
): Promise<(toolName: string) => boolean> {
  const catalog = await generateToolsFromRegistry({ sessionId });
  const catalogToolNames = new Set(catalog.map(({ spec }) => spec.name));
  const policy = getToolExecutionSurfacePolicy();
  return (toolName) =>
    isToolCallableInCatalog({ toolName, catalogToolNames, policy });
}

/**
 * Build the session's turn context in the window between the initialize
 * response and the first user message: the connector catalog join, the
 * turn's skill resolution and the tool catalog. The first turn adopts this
 * context, so its `turn.initialize` catalog and skills steps are lookups;
 * anything that changed in between (a late MCP registration, the router's
 * concrete model) re-keys the memo and rebuilds inside that turn as usual.
 */
export async function prepareSessionTurnContext(
  sessionId: string
): Promise<void> {
  openEagerTurnToolContext();
  await joinConnectorCatalog();
  await generateToolsFromRegistry({ sessionId });
}

/**
 * Of `tools`, those a session about to start offers its model, as its first
 * request will: the connector catalog joins first, so a connector covering
 * an MCP tool removes that tool here as it does there.
 */
export async function getToolsOfferedAtStart(
  sessionId: string,
  tools: readonly FactoryTool[]
): Promise<FactoryTool[]> {
  await joinConnectorCatalog();
  const callable = await getModelCallablePredicate(sessionId);
  return tools.filter((tool) => callable(tool.llmId));
}

/**
 * The skills the catalog's Skill tool can activate: the reminder that lists
 * them derives from the same catalog the model can call, so a session whose
 * tool selection excludes Skill advertises no skills.
 */
export async function getAdvertisableSkills({
  sessionId,
}: {
  sessionId: string;
}): Promise<Skill[]> {
  const catalog = await generateToolsFromRegistry({ sessionId });
  if (!catalog.some(({ spec }) => spec.name === skillTool.llmId)) {
    return [];
  }
  return getAvailableSkillsForReminder();
}

/**
 * The session whose role and tags gate a call made with `context`: a durable
 * program's owning session, else the active one.
 */
function sessionToolContextFor(
  context: ToolExecutionContext | undefined
): SessionToolContext | undefined {
  const sessionExecutionContext =
    context?.baseDependencies?.sessionExecutionContext;
  return (
    sessionExecutionContext && {
      sessionTags: sessionExecutionContext.sessionTags,
    }
  );
}

/**
 * The two halves of dispatch admission, built once per pass. The model half
 * resolves its model on the first candidate it sees; the session half reads
 * its tags when it is built. `getDispatchableTool` and `enabledToolCatalog`
 * both admit with this pair, so the deferral difference is stated once here
 * rather than at each call site.
 */
function dispatchToolPredicates(context: ToolExecutionContext | undefined): {
  enabled: (tool: FactoryTool) => boolean;
  admitted: (tool: FactoryTool) => boolean;
} {
  return {
    enabled: modelToolPredicate(() => dispatchModelId(context)),
    admitted: sessionToolPredicate(sessionToolContextFor(context)),
  };
}

/**
 * The registered tool `toolName` names. A Script call's binding names the
 * tool ({@link exactSelector}) that name must still be: once a catalog change
 * gives the name to another tool, the call names nothing.
 */
function getNamedTool(
  toolName: string,
  binding?: Pick<ScriptBinding, 'selector'>
): FactoryTool | undefined {
  const tool = getTUIToolRegistry().getToolByLlmId(toolName);
  return tool && (!binding || exactSelector(tool) === binding.selector)
    ? tool
    : undefined;
}

/**
 * The registered tool dispatch would run for `toolName` with `context`, or
 * undefined when there is none, the model disables it, or the session's role
 * and tags exclude it: the same predicates that build the model's catalog,
 * applied to the one registration {@link getNamedTool} finds.
 * Resolved once per call and handed to the preflight, so the preflight never
 * judges the input of a tool the session cannot run. The resolved tool
 * travels to every check on the dispatch path (sandbox, preflight,
 * confirmation, risk classification), so none of them resolves the call
 * again. A tool the exec selection leaves out still resolves, so dispatch
 * can word the exec refusal.
 */
export function getDispatchableTool(
  toolName: string,
  context: ToolExecutionContext | undefined,
  binding?: Pick<ScriptBinding, 'selector'>
): FactoryTool | undefined {
  const tool = getNamedTool(toolName, binding);
  if (!tool) return undefined;
  const { enabled, admitted } = dispatchToolPredicates(context);
  return enabled(tool) && admitted(tool) ? tool : undefined;
}

/** The tools this model and session can run, for wording a refusal. */
function enabledToolCatalog(
  context: ToolExecutionContext | undefined
): FactoryTool[] {
  const { enabled, admitted } = dispatchToolPredicates(context);
  return getTUIToolRegistry().getAllTools().filter(enabled).filter(admitted);
}

/**
 * Script callers carry the decision captured at launch; direct calls read the
 * turn's, so a tag cleared mid-turn does not end the side chat's policy.
 */
export function isSideChatCall(
  context: ToolExecutionContext | undefined
): boolean {
  const sessionExecutionContext =
    context?.baseDependencies?.sessionExecutionContext;
  return sessionExecutionContext
    ? sessionExecutionContext.isSideChat
    : isSideChatSession();
}

/** Whether side-chat admission refuses `toolName` whatever its input. */
export function isToolNameRefusedInSideChat(
  toolName: string,
  context: ToolExecutionContext | undefined
): boolean {
  return isSideChatCall(context) && !isToolAllowedInSideChat(toolName);
}

/**
 * Whether the model can call `toolName` this turn: admission would take it,
 * and the turn's catalog reaches it, directly or through Script.
 */
export async function canModelCallTool(
  toolName: string,
  sessionId: string | null
): Promise<boolean> {
  if (isToolNameRefusedInSideChat(toolName, undefined)) return false;
  return (await getModelCallablePredicate(sessionId))(toolName);
}

/**
 * Admit a model call: the registration it dispatches to, resolved here and
 * nowhere later. Every check on the dispatch path (input shape, hooks,
 * sandbox, confirmation, the permission wait, execution) receives this
 * pair, so a registration that appears or changes after admission cannot
 * run under a decision made about another. A call that resolves to nothing,
 * or to a tool this session or exec selection cannot run, is refused here
 * with a thrown `MetaError` wording why, before any hook or validation sees
 * it; the enabled catalog is built only to word that refusal. A Script call
 * passes its binding, which refuses the call once its name belongs to
 * another tool.
 */
export async function admitToolCall(
  toolName: string,
  context: ToolExecutionContext | undefined,
  binding?: Pick<ScriptBinding, 'selector'>
): Promise<AdmittedTool> {
  await ensureTuiToolCatalogReady();
  // Side chats replay main's prefix, not a dispatchable MCP catalog. Apply
  // their tool boundary before resolving or preparing an external invocation.
  if (isToolNameRefusedInSideChat(toolName, context)) {
    throw new MetaError(
      buildSideChatDenialMessage({ name: toolName, input: {} }),
      { toolName }
    );
  }
  const tool = getDispatchableTool(toolName, context, binding);
  const connector = tool && getRegisteredConnectorToolOf(tool);
  const allowedExecTools = getExecRuntimeConfig().getAllowedToolIds();
  const enabledCatalog = (): FactoryTool[] => enabledToolCatalog(context);

  if (!tool) {
    // ConnectorSearch is retired, but an older transcript (or stale habit)
    // may still call it. Redirect to the new flow instead of a bare
    // "unknown tool" error.
    if (toolName === TOOL_LLM_ID_CONNECTOR_SEARCH) {
      throw new MetaError(
        buildRetiredConnectorSearchMessage(getToolExecutionSurfacePolicy()),
        { toolName }
      );
    }

    // Wording only: a registered tool the session cannot run gets guidance,
    // an unknown one gets suggestions.
    const registry = getTUIToolRegistry();
    const registeredTool = binding
      ? getNamedTool(toolName, binding)
      : (registry.getToolByLlmId(toolName) ?? registry.getTool(toolName));
    const isUnavailableFileTool =
      LEGACY_FILE_TOOL_NAMES.has(toolName) ||
      (registeredTool ? FILE_EDIT_TOOL_IDS.has(registeredTool.id) : false);
    if (registeredTool || isUnavailableFileTool) {
      throw new MetaError(
        getUnavailableToolErrorMessage({
          toolName,
          registeredTool,
          enabledTools: enabledCatalog(),
          allowedToolIds: allowedExecTools,
        })
      );
    }
    // A Script binds its tools for the whole run; a new run binds the tools
    // registered now.
    if (binding) {
      throw new MetaError(
        `The name ${toolName} no longer resolves to the tool this Script bound; start a new Script`,
        { toolName }
      );
    }

    // Prefer the session's request-build catalog snapshot for suggestions; a
    // bare rebuild here would re-emit skill metrics and re-run the connector
    // merge just to format an error. The rebuild (with the session threaded)
    // only runs when no snapshot exists, i.e. tool search is off.
    const connectorSessionId = resolveConnectorSessionId(context?.sessionId);
    const toolSuggestionRegistry =
      getDeferredToolsForSearch(connectorSessionId);
    const suggestionCatalog =
      toolSuggestionRegistry.length > 0
        ? toolSuggestionRegistry
        : await generateToolsFromRegistry({ sessionId: connectorSessionId });
    const spelling = catalogSpellingFor(getToolExecutionSurfacePolicy());
    throw new MetaError(
      formatToolNotFoundMessage(
        [toolName],
        spelling.entries(suggestionCatalog),
        spelling
      )
    );
  }

  if (!isToolAvailableUnderChildCapabilityPolicy(tool.id)) {
    throw new MetaError(`Tool ${toolName} is not available in this session`, {
      toolName,
    });
  }

  if (
    allowedExecTools &&
    !allowedExecTools.has(tool.id) &&
    !isToolGrantedByConfiguredChildCapability(tool.id)
  ) {
    throw new MetaError(
      getToolNotPermittedErrorMessage({
        toolName,
        enabledTools: enabledCatalog(),
        allowedToolIds: allowedExecTools,
      })
    );
  }

  const executor = getTUIToolRegistry().getExecutor(tool.id);
  if (!executor) {
    throw new MetaError(`Tool not registered: ${toolName}`, { toolName });
  }
  if (tool.mcpIdentity) {
    // Provider ids are allocated across every server, so a catalog refresh
    // can hand this name to another server's tool. The advertised identity is
    // the tool the model meant, whatever protocol its connection speaks.
    const advertised = context?.advertisedMcpTools;
    const expectedIdentity = advertised?.get(toolName)?.mcpIdentity;
    if (
      advertised &&
      (expectedIdentity?.serverName !== tool.mcpIdentity.serverName ||
        expectedIdentity?.toolName !== tool.mcpIdentity.toolName)
    ) {
      throw new MetaError(
        `MCP tool ${toolName} changed since its definition was advertised. Retry using the current tool catalog.`,
        { toolName }
      );
    }
    const prepared = await getMcpService().prepareToolForInvocation(
      tool,
      context?.abortSignal
    );
    if (prepared) return prepared;
  }
  return connector ? { tool, executor, connector } : { tool, executor };
}

/**
 * {@link admitToolCall} for a model's tool use, with its input repaired
 * against the admitted registration ({@link repairToolInput}). That input is
 * what every later check and the executor read, and the live card shows it,
 * as for a hook rewrite; the model's history keeps the arguments it sent.
 */
export async function admitToolUse(
  toolUse: { id: string; name: string; input: Record<string, unknown> },
  context: ToolExecutionContext | undefined
): Promise<AdmittedTool & { input: Record<string, unknown> }> {
  const admitted = await admitToolCall(toolUse.name, context);
  const input = repairToolInput(toolUse.input, admitted.tool);
  if (input === toolUse.input) return { ...admitted, input };
  logInfo('[Tool] Tool input repaired before validation', {
    toolCallId: toolUse.id,
    toolName: toolUse.name,
  });
  const sessionId =
    context?.sessionId || getSessionService().getCurrentSessionId();
  if (sessionId) {
    agentEventBus.emit(AgentEvent.ToolCallProgress, {
      id: toolUse.id,
      partialInput: input,
      replaceInput: true,
      sessionId,
    });
  }
  return { ...admitted, input };
}

/**
 * `toolUses` with each input repaired as {@link admitToolUse} will, against
 * the registration dispatch resolves for it now, for a pass that judges a
 * batch before admitting it.
 */
export function withRepairedInputs<
  T extends { name: string; input: Record<string, unknown> },
>(toolUses: readonly T[], context: ToolExecutionContext | undefined): T[] {
  return toolUses.map((toolUse) => {
    const tool = getDispatchableTool(toolUse.name, context);
    return tool
      ? { ...toolUse, input: repairToolInput(toolUse.input, tool) }
      : toolUse;
  });
}

/**
 * The input-shape decision for a model call as a typed denial, or
 * `undefined` when the input passes. `tool` is the registration dispatch
 * resolved for the call ({@link getDispatchableTool}). Side-effect free so
 * every path that classifies raw or edited input before confirmation can call
 * it without double-counting telemetry.
 */
export function denyInvalidToolInput(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool
): PreToolUsePreflightDenial | undefined {
  const problem = findToolInputProblem(toolName, toolInput, tool);
  return problem && toolInputProblemDenial(problem, ToolInputSource.Model);
}

/**
 * The blocklist decision as a typed denial, or `undefined` when the input
 * passes. The `policy` source travels with the denial so the caller
 * stamping `tool.decision_source` cannot mistake it for a hook decision.
 */
function blockedCommandDenial(
  toolName: string,
  toolInput: Record<string, unknown>
): PreToolUsePreflightDenial | undefined {
  if (toolName !== 'Execute' || typeof toolInput.command !== 'string') {
    return undefined;
  }

  const blockedMessage = sessionConfigService.getBlockedCommandMessage(
    toolInput.command
  );
  if (!blockedMessage) {
    return undefined;
  }
  return {
    kind: 'deny',
    reason: blockedMessage,
    source: ToolDecisionSource.Policy,
  };
}

/**
 * The risk params an Execute call omits while the advertised schema asks
 * for them, or `undefined` when the input passes. Providers do not enforce
 * a tool schema's `required` list without strict tool use, and the runtime
 * schema backfills an omission with a HIGH-risk default, so without this
 * check a model that drops the params gets no corrective signal and every
 * such call degrades into a HIGH-risk confirmation prompt.
 *
 * Presence-only by design: a provided-but-invalid value keeps today's
 * parse-to-HIGH fallback, and full schema validation would also reject on
 * unrelated fields, a behavior change beyond this contract.
 *
 * `counts` keeps only the omissions a caller can vouch for, each as a
 * `missing_risk_params` issue at its param.
 */
export function findExecuteRiskParamsProblem(
  toolName: string,
  toolInput: Record<string, unknown>,
  counts: (issue: ToolInputIssue) => boolean = () => true
): ToolInputProblem | undefined {
  if (
    toolName !== TOOL_LLM_ID_EXECUTE ||
    !sentExecuteSchemaIncludesRiskParams()
  ) {
    return undefined;
  }

  const missingParams = EXECUTE_RISK_PARAM_KEYS.filter(
    (param) =>
      toolInput[param] === undefined &&
      counts({ code: ToolInputIssueCode.MissingRiskParams, path: [param] })
  );
  if (missingParams.length === 0) {
    return undefined;
  }

  const missingList = missingParams.map((param) => `"${param}"`).join(', ');
  const riskLevelList = Object.values(RiskLevel)
    .map((level) => `"${level}"`)
    .join(', ');
  return {
    problem:
      `${EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX}${missingParams.length > 1 ? 's' : ''} ${missingList}. ` +
      `Re-send the same command and include riskLevel (one of ${riskLevelList}).`,
    fields: missingParams,
    issueKinds: [ToolInputIssueCode.MissingRiskParams],
  };
}

/**
 * The denial dispatch's input policy gives a call whose input came from
 * `source`, in its fixed order: input shape (the tool's schema), then the
 * blocklist, then the missing risk params, which `riskParams` false skips.
 * Pure, so the Script preflight asks it exactly what dispatch would deny;
 * the caller reports what it acts on
 * ({@link reportPolicyInputDenial}). `counts` keeps only the input issues a
 * caller can vouch for.
 */
export function findPolicyInputDenial(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  {
    source = ToolInputSource.Model,
    counts = () => true,
    riskParams = true,
  }: {
    source?: ToolInputSource;
    counts?: (issue: ToolInputIssue) => boolean;
    riskParams?: boolean;
  } = {}
): PolicyInputDenial | undefined {
  const invalid = findToolInputProblem(toolName, toolInput, tool, counts);
  if (invalid) {
    return {
      check: PolicyInputCheck.Shape,
      problem: invalid,
      denial: toolInputProblemDenial(invalid, source),
    };
  }
  const blocked = blockedCommandDenial(toolName, toolInput);
  if (blocked) return { check: PolicyInputCheck.Blocklist, denial: blocked };
  const missing = riskParams
    ? findExecuteRiskParamsProblem(toolName, toolInput, counts)
    : undefined;
  return (
    missing && {
      check: PolicyInputCheck.RiskParams,
      problem: missing,
      denial: {
        kind: 'deny',
        reason: missing.problem,
        source: ToolDecisionSource.Policy,
      },
    }
  );
}

/**
 * Breadcrumb and counter for a policy input denial dispatch acts on, once
 * per denied call. None records command content (CMEK policy).
 */
function reportPolicyInputDenial(
  toolName: string,
  denied: PolicyInputDenial,
  source: ToolInputSource,
  surface: ToolExecutionSurface
): void {
  switch (denied.check) {
    case PolicyInputCheck.Shape:
      reportToolInputProblem(toolName, source, surface, denied.problem);
      return;
    case PolicyInputCheck.Blocklist:
      // A dedicated counter keeps blocklist hits distinguishable in audit
      // telemetry from hook denials and other tool errors.
      logInfo('[Tool] Execute command blocked by blocklist', { toolName });
      CustomerMetrics.addToCounter(MetricName.COMMAND_BLOCKED, 1, {
        [AttributeName.TOOL_NAME]: toolName,
      });
      return;
    case PolicyInputCheck.RiskParams:
      logInfo('[Tool] Execute call missing required risk params', {
        toolName,
      });
      return;
    default:
      assertNever(denied);
  }
}

/** The session a call's hooks and shadow risk observation report. */
function resolveToolCallSession(context?: ToolExecutionContext) {
  const sessionExecutionContext =
    context?.baseDependencies?.sessionExecutionContext;
  return {
    sessionExecutionContext,
    sessionId:
      context?.sessionId ||
      context?.baseDependencies?.sessionId ||
      getSessionService().getCurrentSessionId() ||
      undefined,
    transcriptPath:
      sessionExecutionContext?.transcriptPath ??
      getSessionService().getSessionTranscriptPath() ??
      '',
    cwd:
      context?.baseDependencies?.workingDirectoryFullPath ??
      getAgentWorkingDirectory(),
  };
}

/**
 * Start the shadow risk classification for an approved Execute call whose
 * confirmation turned on the model's risk label. Declined calls never get
 * here, and calls a hook approved are skipped, so the shadow observes only the
 * decision an enforcing classifier would make.
 * Fire-and-forget: the observation never delays or fails the call.
 */
function observeRiskGatedCall(
  toolName: string,
  tool: FactoryTool,
  preflight: Exclude<PreToolUsePreflightResult, { kind: 'deny' }>,
  confirmationAutonomyLevel: ToolExecutionContext['confirmationAutonomyLevel'],
  context?: ToolExecutionContext
): void {
  const observe = async () => {
    const toolInput = preflight.effectiveInput;
    if (
      preflight.kind !== 'proceed' ||
      toolName !== TOOL_LLM_ID_EXECUTE ||
      typeof toolInput.command !== 'string' ||
      !isRiskClassificationShadowEnabled() ||
      resolveExecuteConfirmationBasis(toolInput.command).kind !== 'risk-level'
    ) {
      return;
    }
    const { sessionExecutionContext, sessionId, transcriptPath, cwd } =
      resolveToolCallSession(context);
    await observeIndependentRiskClassification({
      toolName,
      tool,
      toolInput,
      cwd,
      sessionId,
      transcriptPath,
      toolCallId: context?.toolCallId,
      autonomyLevel:
        confirmationAutonomyLevel ??
        resolveConfirmationSessionPolicy(sessionExecutionContext).autonomyLevel,
      isCallCancelled: context?.isCallCancelled,
    });
  };
  observe().catch((error) => {
    logException(
      error,
      '[Tool] Risk classification background observation failed'
    );
  });
}

export async function runPreToolUsePreflight(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  surface: ToolExecutionSurface,
  context?: ToolExecutionContext
): Promise<PreToolUsePreflightResult> {
  let effectiveInput = toolInput;
  let kind: 'proceed' | 'allow-bypass' = 'proceed';
  let sandboxScopedReadPaths: string[] = [];

  try {
    const { sessionExecutionContext, sessionId, transcriptPath, cwd } =
      resolveToolCallSession(context);
    const currentMode =
      sessionExecutionContext?.autonomyMode ??
      getSessionService().getCurrentAutonomyMode();
    const outcome = await executeHooksWithDisplay(
      HookEventName.PreToolUse,
      {
        session_id: sessionId ?? 'unknown',
        transcript_path: transcriptPath,
        cwd,
        permission_mode: convertAutonomyModeToPermissionMode(currentMode),
        hook_event_name: HookEventName.PreToolUse,
        tool_name: toolName,
        tool_input: effectiveInput,
      },
      context,
      tool.mcpIdentity
    );

    if (outcome.kind === 'stop') {
      throw new HookStopError(outcome.reason, outcome.noticeAppended);
    }
    if (outcome.kind === 'block') {
      return { kind: 'deny', reason: outcome.reason };
    }
    if (outcome.kind === 'allow') {
      kind = 'allow-bypass';
    }

    if (outcome.updatedInput) {
      effectiveInput = { ...effectiveInput, ...outcome.updatedInput.input };
      logInfo('[Tool] Tool input modified by hook');
      if (!outcome.updatedInput.preserveRiskLevel) {
        effectiveInput = discardStaleRiskLabelForModifiedExecute(
          toolName,
          toolInput,
          effectiveInput
        );
      }
      // Reject a malformed or blocked rewrite before the sandbox can prompt
      // for it, as a typed denial rather than a throw. The risk params are a
      // model-authoring contract, which a rewrite is not held to.
      const rewriteDenial = findPolicyInputDenial(
        toolName,
        effectiveInput,
        tool,
        { source: ToolInputSource.Hook, riskParams: false }
      );
      if (rewriteDenial) {
        reportPolicyInputDenial(
          toolName,
          rewriteDenial,
          ToolInputSource.Hook,
          surface
        );
        return rewriteDenial.denial;
      }
      sandboxScopedReadPaths = await enforceSandboxForHookModifiedInput(
        toolName,
        effectiveInput,
        tool,
        context
      );
    }
  } catch (error) {
    // Re-throw tool execution control errors. ToolExecutionControlError is
    // matched by name: MetaError's constructor resets its prototype and it
    // does not restore it.
    if (error instanceof Error) {
      const errorName = error.name;
      if (
        errorName === 'ToolExecutionControlError' ||
        error instanceof HookStopError ||
        errorName === 'ToolAbortError'
      ) {
        throw error;
      }
    }
    // Log unexpected errors but don't block tool execution
    logException(
      error,
      '[Tool] Unexpected error in hook execution - continuing with tool'
    );
  }

  return {
    kind,
    effectiveInput,
    ...(sandboxScopedReadPaths.length > 0 ? { sandboxScopedReadPaths } : {}),
  };
}

/** Format a PostToolUse block or unobserved stop reason with the standard prefix. */
export function formatPostToolUseFeedback(reason: string): string {
  return `${getI18n().t('common:hooks.postToolUseFeedbackPrefix')} ${reason}`;
}

/**
 * Run PostToolUse hooks for a completed tool call (direct or nested inside a
 * Script) and return the verdict as data: model-facing reminders (contexts and
 * any block reason) plus an optional `HookStopError` when a hook requested
 * `continue: false`. When `toolResponse` is a function, it is evaluated only
 * if at least one PostToolUse hook matches.
 */
export async function runPostToolUseHooks(params: {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResponse: ToolResultContent | (() => Promise<ToolResultContent>);
  tool: FactoryTool;
  context?: ToolExecutionContext;
}): Promise<PostToolUseHookResult> {
  try {
    const { sessionExecutionContext, sessionId, transcriptPath, cwd } =
      resolveToolCallSession(params.context);
    const currentMode =
      sessionExecutionContext?.autonomyMode ??
      getSessionService().getCurrentAutonomyMode();
    const resolvedSessionId = sessionId ?? 'unknown';
    const baseInput: HookInput = {
      session_id: resolvedSessionId,
      transcript_path: transcriptPath,
      cwd,
      permission_mode: convertAutonomyModeToPermissionMode(currentMode),
      hook_event_name: HookEventName.PostToolUse,
      tool_name: params.toolName,
      tool_input: params.toolInput,
    };
    const { toolResponse } = params;
    const hookContext = {
      ...params.context,
      sessionId: resolvedSessionId,
    };
    const outcome =
      typeof toolResponse === 'function'
        ? await executeHooksWithDisplay(
            HookEventName.PostToolUse,
            baseInput,
            hookContext,
            params.tool.mcpIdentity,
            undefined,
            async () => ({
              ...baseInput,
              tool_response: await toolResponse(),
            })
          )
        : await executeHooksWithDisplay(
            HookEventName.PostToolUse,
            { ...baseInput, tool_response: toolResponse },
            hookContext,
            params.tool.mcpIdentity
          );

    const llmReminders = [...outcome.contexts];
    if (outcome.kind === 'block') {
      llmReminders.push(formatPostToolUseFeedback(outcome.reason));
    }
    return {
      llmReminders,
      ...(outcome.kind === 'stop'
        ? {
            hookStop: new HookStopError(outcome.reason, outcome.noticeAppended),
          }
        : {}),
    };
  } catch (hookError) {
    if (
      hookError instanceof Error &&
      hookError.name === 'ToolExecutionControlError'
    ) {
      throw hookError;
    }
    logException(hookError, '[Tool] PostToolUse hook execution failed');
    return { llmReminders: [] };
  }
}

interface SingleToolPolicyPreflightParams {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The tool dispatch resolved for the call; see {@link getDispatchableTool}. */
  tool: FactoryTool;
  surface: ToolExecutionSurface;
  context?: ToolExecutionContext;
}

interface SpecModePolicyScope {
  isSpecMode: boolean;
  workingDirectory: string;
}

function isSpecDocumentPath(workingDirectory: string, filePath: string) {
  const parentDir = path.dirname(path.resolve(workingDirectory, filePath));
  const factoryDirName = path.basename(path.dirname(parentDir));
  return (
    path.basename(parentDir) === 'specs' &&
    (factoryDirName === '.factory' || factoryDirName === '.factory-dev')
  );
}

/**
 * Tools Spec Mode refuses outright. The file-modifying tools are allowed when
 * every target is a spec document; these have no such target: a planning
 * session must not change what an automation's next run reads, what its
 * skills say, or what a past run is reported as.
 */
const SPEC_MODE_REFUSED_TOOL_IDS = AUTOMATION_WRITE_TOOL_IDS;

/** Whether Spec Mode restricts this tool at all; see {@link isToolAllowedInSpecMode}. */
export function isSpecModeRestrictedTool(toolId: string): boolean {
  return (
    FILE_MOD_TOOL_IDS.has(toolId) || SPEC_MODE_REFUSED_TOOL_IDS.has(toolId)
  );
}

/**
 * Spec Mode blocks native file edits outside `.factory/specs` unless Mission
 * planning owns the session, and automation memory, skill, and run-outcome
 * edits everywhere: a skill is a file the model writes for the user, and
 * nothing it writes may land before the proposal is approved. Direct and
 * Script dispatch share this check; `scope` defaults to the active session.
 */
export function isToolAllowedInSpecMode(
  toolName: string,
  toolInput: Record<string, unknown>,
  scope?: SpecModePolicyScope
): boolean {
  const { isSpecMode, workingDirectory } = scope ?? {
    isSpecMode: getSessionService().isSpecMode(),
    workingDirectory: getAgentWorkingDirectory(),
  };
  if (!isSpecMode) return true;
  const toolId = buildLlmidToIdMap()[toolName] || toolName;
  if (SPEC_MODE_REFUSED_TOOL_IDS.has(toolId)) return false;
  if (!FILE_MOD_TOOL_IDS.has(toolId)) return true;

  // Every path the call writes, an ApplyPatch's move destinations included,
  // must be a spec document.
  const targetPaths = fileWriteTargets(toolId, toolInput);
  if (targetPaths.length === 0) return false;
  return targetPaths.every((filePath) =>
    isSpecDocumentPath(workingDirectory, filePath)
  );
}

/**
 * Whether a side chat may run this Execute call: only commands proven
 * read-only, never on the model's risk label or a user allow entry alone.
 */
function isSideChatExecuteProven(
  toolInput: Record<string, unknown>,
  context: ToolExecutionContext | undefined
): boolean {
  const { command, fireAndForget } = toolInput;
  // A background process would outlive the side chat's turn, and its
  // launch path skips the safe git rewrite.
  if (typeof command !== 'string' || fireAndForget === true) return false;
  // Its git reads run rewritten, and a wrapper's payload is not.
  if (sessionConfigService.forceSafeGitReads(command) === undefined) {
    return false;
  }
  // A side chat never auto-runs a call its main session would prompt for or
  // block, so the main session's decision gates the read-only proof below.
  const authorization = authorizeExecuteCall(
    command,
    toolInput.riskLevel,
    context?.baseDependencies?.sessionExecutionContext
  );
  if (authorization.kind !== ExecuteAuthorizationKind.Run) return false;
  const dialect = getExecuteShellSearchDialect();
  return (
    // The built-in allowlist check parses POSIX shell, which proves nothing
    // about the PowerShell that runs Execute on Windows.
    (dialect === ShellSearchDialect.Posix &&
      sessionConfigService.isBuiltInReadOnlyCommand(command, {
        workingDirectory:
          context?.baseDependencies?.workingDirectoryFullPath ??
          getAgentWorkingDirectory(),
      })) ||
    (getFlag(FactoryFeatureFlags.RollSearchIntoExecute) &&
      // The search classifier unwraps `cmd /c` and reads its payload as POSIX
      // shell, but CMD looks a program up in the current directory first, so
      // `cmd /c ls` can run a workspace `ls.bat`.
      sessionConfigService.isShellWrapperProven(command, {
        acceptCmd: false,
      }) &&
      // The side chat's boundary is local: a UNC path makes PowerShell
      // contact the named host.
      isLocalReadOnlyShellSearchCommand(command, dialect))
  );
}

/** The inputs naming what each native file tool reads. */
const NATIVE_FILE_TOOL_PATH_FIELDS: ReadonlyMap<string, readonly string[]> =
  new Map([
    [TOOL_LLM_ID_READ, ['file_path']],
    [TOOL_LLM_ID_LS, ['directory_path']],
    [TOOL_LLM_ID_GREP, ['path']],
    [TOOL_LLM_ID_GLOB, ['folder', 'patterns']],
  ]);

/**
 * Whether a native file tool call reads a Windows network path, which
 * contacts the named host over SMB. A side chat reads only local files.
 */
function readsWindowsNetworkPath(
  toolName: string,
  toolInput: Record<string, unknown>
): boolean {
  if (process.platform !== 'win32') return false;
  const fields = NATIVE_FILE_TOOL_PATH_FIELDS.get(toolName) ?? [];
  return fields.some((field) => {
    const value = toolInput[field];
    const targets: unknown[] = Array.isArray(value) ? value : [value];
    return targets.some(
      (target) => typeof target === 'string' && isWindowsNetworkPath(target)
    );
  });
}

function isSideChatToolInputAllowed(
  toolName: string,
  toolInput: Record<string, unknown>,
  context: ToolExecutionContext | undefined
): boolean {
  return (
    !readsWindowsNetworkPath(toolName, toolInput) &&
    (toolName !== TOOL_LLM_ID_EXECUTE ||
      isSideChatExecuteProven(toolInput, context))
  );
}

/**
 * Whether admission or input preflight refuses this side-chat call, without
 * its breadcrumb. A dispatcher skips sandbox access for such a call, since
 * no answer could let it run.
 */
export function isRefusedInSideChat(
  toolName: string,
  toolInput: Record<string, unknown>,
  context: ToolExecutionContext | undefined
): boolean {
  return (
    isSideChatCall(context) &&
    (!isToolAllowedInSideChat(toolName) ||
      !isSideChatToolInputAllowed(toolName, toolInput, context))
  );
}

/**
 * Input policy for tools admitted to a side chat: local reads and proven
 * read-only commands only. Admission owns the tool-name boundary; this gate
 * checks input again after rewrites.
 */
function denySideChatToolInput(
  toolName: string,
  toolInput: Record<string, unknown>,
  context: ToolExecutionContext | undefined
): PreToolUsePreflightDenial | undefined {
  if (isSideChatToolInputAllowed(toolName, toolInput, context)) {
    return undefined;
  }
  logInfo('[Tool] Tool denied in side chat', { toolName });
  return {
    kind: 'deny',
    reason: buildSideChatDenialMessage({ name: toolName, input: toolInput }),
    source: ToolDecisionSource.Policy,
  };
}

/**
 * Run the policy gates that every single tool call reaches before sandbox
 * approval and confirmation. Callers may retain their existing batch UX by
 * consuming the returned preflight before they request permission.
 *
 * Command policy runs in {@link findPolicyInputDenial}'s fixed order, and
 * all of it precedes hooks on the first pass. `runPreToolUsePreflight`
 * re-checks input shape on a hook rewrite before its blocklist and sandbox
 * checks, so neither a sandbox prompt nor confirmation sees a call the
 * executor would reject.
 * Owning that order here keeps every dispatch path (direct, Script, and any
 * future one) on the same contract without restating it at each call site.
 * In a /btw side chat, {@link denySideChatToolInput} checks admitted input
 * first and again after a hook rewrite, so a side chat never prompts.
 */
export async function runSingleToolPolicyPreflight({
  toolName,
  toolInput,
  tool,
  surface,
  context,
}: SingleToolPolicyPreflightParams): Promise<PreToolUsePreflightResult> {
  const isSideChat = isSideChatCall(context);
  // Before input validation and hooks, so a call a side chat may not make
  // never reaches a hook that could run it.
  const sideChatDenial = isSideChat
    ? denySideChatToolInput(toolName, toolInput, context)
    : undefined;
  if (sideChatDenial) {
    return sideChatDenial;
  }
  const suppliedPreflight = context?.preToolUsePreflight;
  // The blocklist re-runs even on the second pass (supplied preflight):
  // callers re-derive the executed input between passes, so the string
  // about to run must be re-checked. The missing-risk-params check is a
  // model-authoring contract enforced once at the dispatch boundary: after
  // a hook rewrite the stale-label discard legitimately strips the param,
  // and re-checking would deny a call the user already approved.
  const denied = findPolicyInputDenial(toolName, toolInput, tool, {
    riskParams: !suppliedPreflight,
  });
  if (denied) {
    reportPolicyInputDenial(toolName, denied, ToolInputSource.Model, surface);
    return denied.denial;
  }
  const preflight =
    suppliedPreflight ??
    (await runPreToolUsePreflight(toolName, toolInput, tool, surface, context));
  if (context?.abortSignal?.aborted) {
    throw new ToolAbortError();
  }
  if (isSideChat && preflight.kind !== 'deny') {
    const rewriteDenial =
      preflight.effectiveInput === toolInput
        ? undefined
        : denySideChatToolInput(toolName, preflight.effectiveInput, context);
    return (
      rewriteDenial ?? {
        ...preflight,
        kind: 'allow-bypass',
        source: ToolDecisionSource.Policy,
      }
    );
  }
  return preflight;
}

interface ToolRunParams {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The registration {@link admitToolCall} admitted for this call. */
  admitted: AdmittedTool;
  context?: ToolExecutionContext;
  /**
   * Set for a program's call: executors give it durable structured outcomes
   * and program-safe failures in place of model-facing text.
   */
  programmaticExecution?: true;
}

/**
 * The dependencies a call made under `context` executes with. Durable
 * program callers keep the dependencies from their owning session so
 * execution does not drift to whichever interactive session happens to be
 * active later.
 */
export function buildToolDependencies(
  context: ToolExecutionContext | undefined,
  confirmationAutonomyLevel: ToolExecutionContext['confirmationAutonomyLevel'],
  {
    programmaticExecution,
    rewriteSandboxScopedReadPaths,
    scriptBindings,
  }: Pick<ToolRunParams, 'programmaticExecution'> &
    Pick<AdmittedTool, 'scriptBindings'> & {
      /** The read paths a hook rewrite's sandbox check scoped to the call. */
      rewriteSandboxScopedReadPaths?: string[];
    } = {}
): CliClientToolDependencies {
  const baseDependencies = context?.baseDependencies;
  const sessionService = getSessionService();
  const settingsService = getSettingsService();
  // Use provided abort signal or create a "never abort" fallback
  const abortSignal =
    context?.abortSignal ??
    baseDependencies?.abortSignal ??
    new AbortController().signal;

  // Build topLevelModel from session settings so tools like Task can inherit the parent model.
  // Use sessionService (not settingsService) to respect --model overrides from CLI args,
  // e.g. when mission workers are spawned with a specific model via --model.
  const topLevelModel =
    baseDependencies?.topLevelModel ??
    (() => {
      const currentModelId = sessionService.getModel();
      const currentReasoningEffort =
        sessionService.getRequestedReasoningEffort();
      const modelConfig = getTuiModelConfig(currentModelId);
      return {
        id: currentModelId as ModelID,
        reasoningEffort: currentReasoningEffort,
        modelProvider: modelConfig.modelProvider,
      } satisfies Pick<LLMModel, 'id' | 'modelProvider' | 'reasoningEffort'>;
    })();

  // Note: CLI doesn't have all the dependencies that web has (sessionAgentConfig, etc.)
  // so we use a type assertion here. The core fields needed for CLI tool execution are provided.
  const resolvedSessionId =
    context?.sessionId ||
    baseDependencies?.sessionId ||
    sessionService.getCurrentSessionId() ||
    undefined;
  const dependencies: CliClientToolDependencies = {
    ...baseDependencies,
    sessionId: resolvedSessionId ?? 'unknown',
    workingDirectoryFullPath:
      baseDependencies?.workingDirectoryFullPath ?? getAgentWorkingDirectory(),
    ideClient: context?.ideClient ?? baseDependencies?.ideClient,
    programmaticExecution,
    // The call's own, never the enclosing Script's.
    scriptBindings,
    abortSignal,
    topLevelModel,
    // @ts-expect-error - userId is not on the type; CLI is not finalized
    userId: 'unknown',
    getIsRemoteWorkspaceConnected:
      baseDependencies?.getIsRemoteWorkspaceConnected ?? (() => false),
    toolMessageId: baseDependencies?.toolMessageId ?? 'unknown',
    toolCallId:
      context?.toolCallId ?? baseDependencies?.toolCallId ?? 'unknown',
    repositoriesInContext: baseDependencies?.repositoriesInContext ?? [],
    // In TUI/exec mode, get droidShieldEnabled from local settings; Daemon
    // (Hackbot ADR-0003 / v8): a session's own override comes first, and
    // airgapped Hackbot sessions default Droid Shield off so disposable web
    // tokens/cookies never stall headless runs (gateway handles redaction).
    droidShieldEnabled:
      baseDependencies?.droidShieldEnabled ??
      sessionService.getDroidShieldEnabled() ??
      (isHackbotAirgapSession(sessionService)
        ? false
        : settingsService.getEnableDroidShield()),
    // Pass user's confirmation decision for tools requiring confirmation
    confirmationOutcome:
      context?.confirmationOutcome ?? baseDependencies?.confirmationOutcome,
    confirmationAutonomyLevel,
    approvedConfirmation:
      context?.approvedConfirmation ?? baseDependencies?.approvedConfirmation,
    exitSpecModeComment:
      context?.exitSpecModeComment ?? baseDependencies?.exitSpecModeComment,
    editedSpecContent:
      context?.editedSpecContent ?? baseDependencies?.editedSpecContent,
    missionProposalComment:
      context?.missionProposalComment ??
      baseDependencies?.missionProposalComment,
    onSideEffectCommitted:
      context?.onSideEffectCommitted ?? baseDependencies?.onSideEffectCommitted,
    // A program caller's capture wins even when it holds no author: the
    // ambient turn may by now belong to someone else.
    attribution:
      baseDependencies?.attribution ??
      captureTurnAttribution(resolvedSessionId),
    approvedBy:
      context?.confirmationRespondedBy ?? baseDependencies?.approvedBy,
    onRespondedBy: context?.onRespondedBy ?? baseDependencies?.onRespondedBy,
    onCancellationResultClaimed:
      context?.onCancellationResultClaimed ??
      baseDependencies?.onCancellationResultClaimed,
    // The enclosing turn's own callback, never inherited from a background Script's launch turn.
    endTurnOnHookStop: context?.endTurnOnHookStop,
    interruptReason:
      context?.interruptReason ?? baseDependencies?.interruptReason,
    toolResultPublicationAborted:
      context?.toolResultPublicationAborted ??
      baseDependencies?.toolResultPublicationAborted,
    replaysPendingCall: context?.replaysPendingCall,
    sandboxScopedReadPaths: mergeSandboxScopedReadPaths(
      context?.sandboxScopedReadPaths ??
        baseDependencies?.sandboxScopedReadPaths,
      rewriteSandboxScopedReadPaths
    ),
    requestPermissionFn:
      context?.requestPermissionFn ?? baseDependencies?.requestPermissionFn,
    requestPermissionDecisionSource:
      context?.requestPermissionDecisionSource ??
      baseDependencies?.requestPermissionDecisionSource,
    structuredOutputObligation:
      context?.structuredOutputObligation ??
      baseDependencies?.structuredOutputObligation,
  };
  return dependencies;
}

/**
 * Run one tool call through the dispatch and policy pipeline shared by the
 * model's direct calls and a program's nested calls, and report what it came
 * to; `executeTool` and `executeToolForProgram` each shape the outcome for
 * their reader.
 */
async function runTool({
  toolName,
  toolInput: initialToolInput,
  admitted: { tool, executor, scriptBindings },
  context,
  programmaticExecution,
}: ToolRunParams): Promise<ToolOutcome> {
  await waitForSandboxInitialization();

  let toolInput = initialToolInput;
  const bound: ResultBound = {
    toolId: tool.id,
    toolCallId: context?.toolCallId || 'unknown',
    tool,
  };
  const settled = (value: unknown): ToolOutcome => ({
    kind: ToolOutcomeKind.Settled,
    value,
  });
  const executionDecision = getExecutionPolicy().decideToolExecution({
    toolUseId: context?.toolCallId ?? '',
    toolName,
  });
  if (executionDecision.kind === 'injected') {
    // The policy owns the injected content and miss synthesis (a miss is an
    // error result); this path only translates errors into its throw idiom.
    if (executionDecision.isError) {
      const message =
        typeof executionDecision.content === 'string'
          ? executionDecision.content
          : (JSON.stringify(executionDecision.content) ??
            String(executionDecision.content));
      throw new ToolExecutionControlError(message);
    }
    return settled(executionDecision.content);
  }

  const baseDependencies = context?.baseDependencies;
  const surface = programmaticExecution
    ? ToolExecutionSurface.Script
    : ToolExecutionSurface.Direct;
  // Deferred until a call is accepted for execution, so denied, unresolved,
  // or not-permitted calls never inflate the per-turn tool-call metrics.
  const turnMetricsParams = {
    sessionId: context?.sessionId ?? baseDependencies?.sessionId,
    toolName,
    surface,
  };
  const recordDispatchForTurnMetrics = (): void => {
    recordAgentTurnToolCall(turnMetricsParams);
  };
  // Failures are only meaningful for calls already counted as dispatched.
  // Aborts are excluded: an interrupted tool says nothing about whether the
  // call was a good one, and counting it would inflate the failure rate of
  // every cancelled turn.
  const recordFailureForTurnMetrics = (error: unknown): void => {
    if (
      error instanceof ToolAbortError ||
      (error instanceof Error && error.name === 'ToolAbortError') ||
      context?.abortSignal?.aborted
    ) {
      return;
    }
    recordAgentTurnToolCallFailure(turnMetricsParams);
  };

  // Hard command rejection (blocked commands / hard denylist) and hook
  // preflight are shared with direct and Script callers. The blocklist is
  // re-enforced inside the Execute executor after hook mutations.
  const preflight = await runSingleToolPolicyPreflight({
    toolName,
    toolInput,
    tool,
    surface,
    context,
  });
  if (preflight.kind === 'deny') {
    throw new ToolExecutionControlError(preflight.reason);
  }
  toolInput = preflight.effectiveInput;
  const confirmationAutonomyLevel =
    context?.confirmationAutonomyLevel ??
    baseDependencies?.confirmationAutonomyLevel;
  observeRiskGatedCall(
    toolName,
    tool,
    preflight,
    confirmationAutonomyLevel,
    context
  );

  const dependencies = buildToolDependencies(
    context,
    confirmationAutonomyLevel,
    {
      programmaticExecution,
      rewriteSandboxScopedReadPaths: preflight.sandboxScopedReadPaths,
      scriptBindings,
    }
  );

  // The one registry touch after admission, and an identity check rather
  // than a resolution: it asks whether the registration admitted (same id
  // and llmId, so the same server and tool; a refresh re-registers a server's
  // tools as new objects) is still held, never which tool the name means
  // now. Disabling an MCP tool unregisters it without disconnecting its
  // server, so a call admitted before the permission wait could otherwise
  // still reach it through the executor bound at admission.
  const heldTool = getTUIToolRegistry().getTool(tool.id);
  if (heldTool?.llmId !== tool.llmId) {
    throw new MetaError(
      getUnavailableToolErrorMessage({
        toolName,
        registeredTool: getTUIToolRegistry().getToolByLlmId(toolName),
        enabledTools: enabledToolCatalog(context),
        allowedToolIds: getExecRuntimeConfig().getAllowedToolIds(),
      }),
      { toolName }
    );
  }

  // Execute the tool
  recordDispatchForTurnMetrics();
  context?.onExecutionStarted?.(tool);
  let produced: ToolExecutionResult;
  try {
    produced = await executeToolGenerator(
      executor.execute(dependencies, toolInput),
      context?.onToolUpdate
    );
  } catch (error) {
    recordFailureForTurnMetrics(error);
    if (error instanceof ToolFeedbackError) {
      // A command that ran and exited non-zero can name an artifact (a PR gh
      // refused to re-create, a branch an earlier `git push` updated), read
      // from the text its row shows.
      recordSessionArtifactsFromToolResult({
        sessionId: dependencies.sessionId,
        toolId: tool.id,
        toolInput,
        result: error.userMessage,
        toolCallId: dependencies.toolCallId,
        cwd: dependencies.workingDirectoryFullPath,
        failure: { carriesValue: error.value !== undefined },
      });
      return {
        kind: ToolOutcomeKind.Failed,
        error,
        bound,
      };
    }
    throw error;
  }
  const { value, userValue } = produced;
  // Runs on the raw result before any reader's shaping so program callers,
  // whose results never reach the model, are covered too. Detectors read the
  // text a direct call shows, which a data result carries separately.
  recordSessionArtifactsFromToolResult({
    sessionId: dependencies.sessionId,
    toolId: tool.id,
    mcpIdentity: tool.mcpIdentity,
    toolInput,
    result: userValue ?? value,
    toolCallId: dependencies.toolCallId,
    cwd: dependencies.workingDirectoryFullPath,
  });

  const declared =
    typeof value === 'string' || isRecord(value) ? value : undefined;
  const projected =
    tool.outputTransform !== undefined && declared !== undefined
      ? projectToolResult(tool, declared)
      : undefined;
  const result: ProducedResult =
    projected !== undefined && declared !== undefined
      ? {
          shape: ProducedShape.Formatted,
          text: projected,
          declared:
            typeof declared === 'string' ? declared : JSON.stringify(declared),
        }
      : userValue !== undefined
        ? { shape: ProducedShape.Data, value, text: userValue }
        : isToolResultBlocks(value)
          ? { shape: ProducedShape.Blocks, blocks: value }
          : typeof value === 'string'
            ? { shape: ProducedShape.Text, text: value }
            : { shape: ProducedShape.Structured, value };
  const outcome: ProducedOutcome = {
    kind: ToolOutcomeKind.Produced,
    ...result,
    llmReminders: produced.llmReminders,
    whole: produced.whole,
    bound,
  };
  return outcome;
}

/**
 * A direct call's stored result: `content` as its UI, SDK and transcript
 * readers see it and, when the model must read other text (a formatted
 * result's, or guidance for the model alone), the bounded text the model
 * reads in its place.
 */
export async function executeTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  admitted: AdmittedTool,
  context?: ToolExecutionContext
): Promise<ModelToolResult> {
  return await modelResult(
    await runTool({ toolName, toolInput, admitted, context })
  );
}

/**
 * Run a tool for an internal program rather than for the model's context.
 *
 * The call uses the same dispatch and policy pipeline as `executeTool`, while
 * allowing executors such as Execute and Task to provide program-safe failure,
 * recovery, and structured-result semantics. The value is serialized once,
 * into the frame the program receives; a result carrying more text than the
 * cap is the call's error, with its row still written from the direct view.
 * Never reachable from an LLM-supplied argument.
 */
export async function executeToolForProgram({
  toolName,
  toolInput,
  admitted,
  context,
  onCompletedOutcome,
}: {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The registration {@link admitToolCall} admitted for this call. */
  admitted: AdmittedTool;
  context: ToolExecutionContext;
  /**
   * Invoked with the completed outcome from `runTool` before `programOutput`
   * encodes it for the worker, so host-side hooks can run even when worker
   * serialization rejects an over-cap result.
   */
  onCompletedOutcome?: (outcome: ToolOutcome) => void;
}): Promise<ProgramToolResult> {
  const outcome = await runTool({
    toolName,
    toolInput,
    admitted,
    context,
    programmaticExecution: true,
  });
  onCompletedOutcome?.(outcome);
  return programOutput(outcome, toolName);
}
