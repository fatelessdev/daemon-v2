import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { LLMModel } from '@factory/common/llm';
import { type Skill } from '@factory/common/settings';
import {
  applyPatchCliTool,
  createCliTool,
  dismissHandoffItemsTool,
  editCliTool,
  endFeatureRunTool,
  exitSpecModeTool,
  executeCliTool,
  fetchUrlTool,
  generateDroidCliTool,
  getSpawnAgentListenersInputJsonSchema,
  getWebSearchDescription,
  getFetchUrlDescription,
  globSearchCliTool,
  grepSearchCliTool,
  HUMAN_INPUT_TOOL_IDS,
  listComputersCliTool,
  lsCliTool,
  parallelWebSearchToolInputJsonSchema,
  proposeMissionTool,
  skillTool,
  stageSettingsChangesTool,
  startMissionRunTool,
  taskCliTool,
  taskOutputCliTool,
  taskStopCliTool,
  todoWriteTool,
  upgradeSessionModelCliTool,
  UPGRADE_SESSION_MODEL_SUBAGENT_DESCRIPTION,
  youWebSearchToolInputJsonSchema,
  youWebSearchToolWithoutKnowledgeInputJsonSchema,
  spawnAgentTool,
  webSearchTool,
} from '@factory/droid-core/tools/definitions';
import {
  DELEGATION_PROMPT_SECTION,
  DELEGATION_PROMPT_SECTION_OPENAI,
  LIST_COMPUTERS_MISSION_V2_DESCRIPTION,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { getExecuteCliDescription } from '@factory/droid-core/tools/definitions/cli/executeCli';
import {
  EXECUTE_RISK_PARAM_KEYS,
  executeCliMinimalInputJsonSchema,
} from '@factory/droid-core/tools/definitions/cli/schema';
import { withoutTaskRemoteExecution } from '@factory/droid-core/tools/definitions/cli/taskCli';
import {
  TODO_WRITE_ACTION_TOOLS,
  TODO_WRITE_ACTION_TOOLS_SEARCH_IN_EXECUTE,
} from '@factory/droid-core/tools/definitions/todo';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  DraftToolFeedback,
  ToolImplementation,
  FactoryTool,
  LLMToolDescriptor,
  ToolOverrides,
} from '@factory/droid-core/tools/types';
import { normalizeToLF } from '@factory/droid-core/tools/utils';
import { splitPatchHunks } from '@factory/droid-core/tools/utils/apply-patch';
import { TOOL_ERROR_PREFIX } from '@factory/droid-core/tools/utils/constants';
import { FileOperation } from '@factory/droid-core/tools/utils/enums';
import { boundModelResult } from '@factory/droid-core/tools/utils/large-output';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { ModelID, ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import {
  RiskLevel,
  TOOL_LLM_ID_CONNECTOR_SEARCH,
  TOOL_LLM_ID_EXECUTE,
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
import { usesWebSearchToolSelectionGuidance } from '@factory/utils/llm';
import {
  hasSubagentSessionTag,
  isInMissionV2Session,
} from '@factory/utils/session';
import { sanitizeSkillName } from '@factory/utils/skills';

import {
  resolveConfirmationAutonomyLevel,
  resolveExecuteConfirmationBasis,
} from '@/agent/autonomy';
import {
  isToolAvailableUnderChildCapabilityPolicy,
  isToolGrantedByConfiguredChildCapability,
} from '@/agent/childCapabilityToolAccess';
import { ToolInputSource } from '@/agent/enums';
import {
  findToolInputProblem,
  reportToolInputProblem,
  toolInputProblemDenial,
} from '@/agent/toolInputValidation';
import {
  getTurnToolContext,
  openEagerTurnToolContext,
} from '@/agent/turnContext';
import type {
  AdmittedTool,
  PreToolUsePreflightDenial,
  PreToolUsePreflightResult,
  ToolCatalogInputs,
  ToolExecutionContext,
  ToolExecutionResult,
} from '@/agent/types';
import { EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX } from '@/constants/constants';
import { getExecutionPolicy } from '@/core/executionPolicy';
import { getRuntimeAuthConfig } from '@/environment';
import { HookEventName, MessageRole } from '@/hooks/enums';
import {
  AgentAbortError,
  HookStopError,
  ToolFeedbackError,
  ToolExecutionControlError,
} from '@/hooks/errors';
import {
  buildLlmidToIdMap,
  FILE_MOD_TOOL_IDS,
} from '@/hooks/segmentToolUsesByConcurrency';
import { type HookExecutionResult, ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getTuiModelConfig } from '@/models/config';
import { getToolExecutionSurfacePolicy } from '@/repl/settings';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { handleAllowAlways } from '@/sandbox/allowAlwaysPersistence';
import { SandboxPromptResult } from '@/sandbox/enums';
import {
  checkHackbotAirgapViolations,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import { staysDeferred } from '@/sandbox/hackbotAirgapPolicy';
import { requestSandboxPermission } from '@/sandbox/SandboxPermissionPrompt';
import {
  checkSandboxViolationsForTool,
  waitForSandboxInitialization,
} from '@/sandbox/sandboxPreCheck';
import type { SandboxPermissionRequestFn } from '@/sandbox/types';
import {
  buildStageSettingsChangesInputSchema,
  chatSettingsCatalogService,
} from '@/services/ChatSettingsCatalogService';
import {
  areSearchToolsRolledIntoExecute,
  getExecRuntimeConfig,
} from '@/services/ExecRuntimeConfigService';
import { executeHooksWithDisplay } from '@/services/hook-utils';
import { getDecompSessionTypeFromTags } from '@/services/mission/sessionTags';
import {
  isRiskClassificationShadowEnabled,
  observeIndependentRiskClassification,
} from '@/services/RiskClassificationService';
import { recordSessionArtifactsFromToolResult } from '@/services/session-artifacts/detectors';
import { sessionConfigService } from '@/services/SessionConfigService';
import {
  getPermissionModeString,
  getSessionService,
} from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { isNestedTaskAvailable } from '@/services/task-invocations/nestedTaskPolicy';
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
import { filterMcpToolsCoveredByConnectors } from '@/tools/executors/client/connectors/catalog';
import { getRetiredConnectorSearchMessage } from '@/tools/executors/client/connectors/connector-call';
import {
  isUnifiedToolGatewayActive,
  setConnectorConnectivityUnknown,
} from '@/tools/executors/client/connectors/connector-gateway';
import { resolveConnectorSessionId } from '@/tools/executors/client/connectors/connector-session';
import {
  hasRegisteredConnectorTools,
  mayReferenceConnectorTool,
  reconcileConnectorTools,
} from '@/tools/executors/client/connectors/connector-tool-registry';
import {
  getConnectedConnectorTools,
  prepareConnectorToolsForTurn,
  prewarmConnectorToolsCache,
} from '@/tools/executors/client/connectors/reminder';
import {
  formatToolNotFoundMessage,
  getDeferredToolsForSearch,
} from '@/tools/executors/client/tool-search-cli';
import { getRetiredCronToolMessage } from '@/tools/loop-tool';
import { getTUIToolRegistry } from '@/tools/registry';
import { CliClientToolDependencies } from '@/tools/types';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { projectToolResult } from '@/utils/outputTransform';
import { getRuntimeShell } from '@/utils/runtimeShell';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import {
  evaluateToolEnabled,
  isTodoWriteEnabledForSession,
  isToolNameAvailableOnExecutionSurface,
  resolveToolModelContext,
} from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import type { ToolModelContext } from '@/utils/toolAvailability/types';

import type { PatchFileEntry } from '@factory/droid-core/tools/utils/types';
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
// orchestrator-only set. The human-input tools (AskUser, ProposeWorkstream)
// have no interactive user to answer inside a mission worker and would
// otherwise hang or be auto-cancelled with no recourse, wasting a turn and
// risking a mission stall.
const WORKER_FORBIDDEN_TOOL_IDS = new Set([
  ...ORCHESTRATOR_TOOL_IDS,
  ...HUMAN_INPUT_TOOL_IDS,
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
  taskOutputCliTool.id,
  taskStopCliTool.id,
  generateDroidCliTool.id,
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
const LEGACY_FILE_TOOL_NAMES = new Set(['Write', 'MultiEdit']);

type SessionToolContext = {
  sessionTags?: SessionTag[];
};

/**
 * Whether the session's decomposition role and tags admit a tool.
 * - Orchestrator sessions: orchestrator tools, no worker tools
 * - Worker sessions: worker tools, no orchestrator tools
 * - Normal sessions: neither
 */
function sessionToolPredicate(
  sessionContext?: SessionToolContext
): (tool: FactoryTool) => boolean {
  const currentTags = sessionContext
    ? sessionContext.sessionTags
    : getSessionService().getCurrentSessionTags();
  const decompSessionType = getDecompSessionTypeFromTags(currentTags);
  const isSubagent = hasSubagentSessionTag(currentTags);
  const nestedTaskAvailable = isSubagent && isNestedTaskAvailable();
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
    !(isSubagent && SUBAGENT_FORBIDDEN_TOOL_IDS.has(tool.id)) &&
    !(isSubagent && tool.id === taskCliTool.id && !nestedTaskAvailable) &&
    !(
      tool.id === todoWriteTool.id && !isTodoWriteEnabledForSession(currentTags)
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
 * The direct-caller shape of a tool error: both messages within the tool's
 * budget, together with the `Error: ` envelope they are stored under.
 */
async function boundToolFeedbackError(
  error: ToolFeedbackError,
  ctx: { toolId: string; toolCallId: string; tool: FactoryTool }
): Promise<ToolFeedbackError> {
  const enveloped = {
    ...ctx,
    reservedBytes: Buffer.byteLength(TOOL_ERROR_PREFIX),
  };
  const message = await boundModelResult(error.message, enveloped);
  const userMessage =
    error.userMessage === error.message
      ? message
      : await boundModelResult(error.userMessage, enveloped);
  return new ToolFeedbackError(
    message,
    userMessage,
    error.errorType,
    error.value,
    error.scriptFailure
  );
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
 */
function isToolSelectedForExec(toolId: string): boolean {
  const allowed = getExecRuntimeConfig().getAllowedToolIds();
  return (
    isToolAvailableUnderChildCapabilityPolicy(toolId) &&
    (!allowed ||
      allowed.has(toolId) ||
      isToolGrantedByConfiguredChildCapability(toolId))
  );
}

function getRegisteredTuiTools(): FactoryTool[] {
  const registry = getTUIToolRegistry();
  return Array.from(
    (
      registry as unknown as {
        registry: Map<string, ToolImplementation<CliClientToolDependencies>>;
      }
    ).registry.values()
  ).map((impl) => impl.tool);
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
): Promise<void> {
  const violations = getToolSandboxViolations({
    toolName,
    toolInput,
    tool,
    cwd:
      context?.baseDependencies?.workingDirectoryFullPath ??
      getAgentWorkingDirectory(),
  });
  if (violations.length === 0) return;

  const requestPermissionFn = context?.requestPermissionFn as
    | SandboxPermissionRequestFn
    | undefined;
  for (const violation of violations) {
    const result = await requestSandboxPermission(
      context?.toolCallId ?? `hook-modified-${toolName}`,
      toolName,
      toolInput,
      violation,
      requestPermissionFn
    );

    if (
      result === SandboxPromptResult.AllowOnce ||
      result === SandboxPromptResult.AllowAlways ||
      result === SandboxPromptResult.AllowAlwaysForExactPath
    ) {
      if (result === SandboxPromptResult.AllowAlways) {
        await handleAllowAlways(violation);
      } else if (result === SandboxPromptResult.AllowAlwaysForExactPath) {
        await handleAllowAlways(violation, true);
      }
      continue;
    }

    const target = violation.path ?? violation.domain ?? 'unknown';
    const denialMessage =
      violation.type === 'tool' || violation.promptable === false
        ? violation.message
        : violation.domain
          ? `Sandbox: network access denied to ${target}`
          : `Sandbox: ${violation.operation} denied to ${target}`;
    throw new ToolExecutionControlError(denialMessage);
  }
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
 * Reconcile the registry's connector tools with the session's connected ones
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
async function syncConnectorToolRegistry(
  sessionId: string | null | undefined,
  turnId: string | undefined
): Promise<void> {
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
 * Whether a model is served by OpenAI. Best-effort and defensive: any failure
 * to resolve the model falls back to false so callers keep the default
 * (non-OpenAI) guidance.
 */
function isModelOpenAI(modelId: string): boolean {
  try {
    return getTuiModelConfig(modelId).modelProvider === ModelProvider.OPENAI;
  } catch {
    return false;
  }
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
// branch. That branch is bypassed entirely only when the user has opted out of
// all confirmations, so the reduced Execute schema (no risk fields) is sent
// only then. High-autonomy and mission sessions still receive the fields: even
// though the classification does not gate there, it keeps the model reasoning
// about risk before autonomous execution.

/**
 * Whether the Execute input schema advertised to the model carries the risk
 * params. Single owner of the condition behind the minimal-schema swap in
 * `generateToolsFromRegistry`, so the swap and the missing-params denial in
 * `denyExecuteMissingRiskParams` cannot drift apart.
 */
function advertisedExecuteSchemaIncludesRiskParams(): boolean {
  return !getExecRuntimeConfig().getSkipAllConfirmations();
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

function captureToolCatalogInputs(
  options: ToolCatalogOptions | undefined,
  validSkills: Skill[]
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
    displayActiveModelId: sessionService.getDisplayActiveModel(),
    effectiveRouterModelId:
      sessionService.getEffectiveFactoryRouterModel()?.modelId,
    specMode: sessionService.isSpecMode(),
    sessionTags: JSON.stringify(sessionService.getCurrentSessionTags() ?? []),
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
    chatSettingsCatalog: chatSettingsCatalogService.get(),
    principalKind: getCachedPrincipalKind(),
    unifiedToolGateway: isUnifiedToolGatewayActive(),
    includeCoAuthoredByDroid: settingsService.getIncludeCoAuthoredByDroid(),
    webSearchDisabled: settingsService.isWebSearchDisabled(),
    useParallelSearchApi: getFlag(FactoryFeatureFlags.UseParallelSearchApi),
    useYouKnowledgeSearch: getFlag(FactoryFeatureFlags.UseYouKnowledgeSearch),
    executeBackgroundCompletionWake: getFlag(
      FactoryFeatureFlags.ExecuteBackgroundCompletionWake
    ),
    advertiseExecuteRiskParams: advertisedExecuteSchemaIncludesRiskParams(),
    searchToolsRolledIntoExecute: areSearchToolsRolledIntoExecute(),
    hasModelInvocableSkills: getModelInvocableSkills(validSkills).length > 0,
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
  const tools = getRegisteredTuiTools();

  let filteredTools = tools
    .filter(modelToolPredicate(() => activeModelId))
    .filter((tool) => isToolSelectedForExec(tool.id))
    .filter(
      (tool) =>
        tool.id !== stageSettingsChangesTool.id ||
        chatSettingsCatalogService.get().length > 0
    );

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
  // read-only explorer subagent) lose them too, matching the evaluated setup.
  const searchToolsRolledIntoExecute = areSearchToolsRolledIntoExecute();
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

function buildToolCatalog(
  options: ToolCatalogOptions | undefined,
  validSkills: Skill[],
  selection: ReturnType<typeof selectToolCatalog>,
  runtimeShell?: Awaited<ReturnType<typeof getRuntimeShell>>
): LLMToolDescriptor[] {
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
  // with a few restraint checks inspired by Claude Code. This is computed once
  // per catalog build so a mid-session model switch is reflected on the next
  // turn without re-registering the Task tool.
  const useOpenAIDelegationGuidance = isModelOpenAI(activeModelId);

  const sessionTags = getSessionService().getCurrentSessionTags();
  // Subagents keep UpgradeSessionModel (router-scoped), but root-focused
  // delegation guidance is dropped because Task children are leaves.
  const isSubagentSession = hasSubagentSessionTag(sessionTags);
  const airgapped = isHackbotAirgapSession();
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
      description = getExecuteCliDescription({
        includeCoAuthoredByDroid,
        runtimeShell: runtimeShell?.kind,
        enableBackgroundCompletionWake,
      });
      if (!advertisedExecuteSchemaIncludesRiskParams()) {
        inputSchema = executeCliMinimalInputJsonSchema;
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
          usesWebSearchToolSelectionGuidance(activeModelId) &&
          filteredTools.some((t) => t.id === fetchUrlTool.id),
      });
      inputSchema = webSearchInputSchema;
    } else if (tool.id === taskCliTool.id) {
      if (useOpenAIDelegationGuidance) {
        description = description.replace(
          DELEGATION_PROMPT_SECTION,
          DELEGATION_PROMPT_SECTION_OPENAI
        );
      }
      // Decided per turn because the Task tool is registered before the
      // session's tags are known. Missions v2 sessions and their subagents
      // reach other machines through SpawnAgent instead.
      if (isInMissionV2Session(sessionTags)) {
        ({ description, inputSchema } = withoutTaskRemoteExecution({
          description,
          inputSchema,
        }));
      }
    } else if (tool.id === todoWriteTool.id && searchToolsRolledIntoExecute) {
      description = description.replace(
        TODO_WRITE_ACTION_TOOLS,
        TODO_WRITE_ACTION_TOOLS_SEARCH_IN_EXECUTE
      );
    } else if (tool.id === upgradeSessionModelCliTool.id && isSubagentSession) {
      description = UPGRADE_SESSION_MODEL_SUBAGENT_DESCRIPTION;
    } else if (
      tool.id === listComputersCliTool.id &&
      isInMissionV2Session(sessionTags)
    ) {
      description = LIST_COMPUTERS_MISSION_V2_DESCRIPTION;
    } else if (
      tool.id === spawnAgentTool.id &&
      getFlag(FactoryFeatureFlags.Listeners)
    ) {
      inputSchema = getSpawnAgentListenersInputJsonSchema();
    } else if (tool.id === stageSettingsChangesTool.id) {
      inputSchema = buildStageSettingsChangesInputSchema(
        chatSettingsCatalogService.get()
      );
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
      ...(staysDeferred(tool, airgapped) ? { deferred: true } : {}),
      sideEffects: tool.sideEffects,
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
): Promise<LLMToolDescriptor[]> {
  await ensureTuiToolCatalogReady();

  const turnContext = getTurnToolContext();
  const context = isTurnCatalogRequest(options) ? turnContext : undefined;
  const validSkills = await loadTurnSkills();
  await syncConnectorToolRegistry(options?.sessionId, turnContext?.turnId);
  let inputs = captureToolCatalogInputs(options, validSkills);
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
    await syncConnectorToolRegistry(options?.sessionId, turnContext?.turnId);
    inputs = captureToolCatalogInputs(options, validSkills);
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
    selection,
    runtimeShell
  );
  if (context) context.catalog = { inputs, descriptors };
  return descriptors;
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
  if (isUnifiedToolGatewayActive() && execSelectionMayIncludeConnectorTools()) {
    await prewarmConnectorToolsCache();
  }
  await generateToolsFromRegistry({ sessionId });
}

/**
 * The skills the catalog's Skill tool can activate: the reminder that lists
 * them derives from the same catalog the model can call, so a session whose
 * tool selection excludes Skill advertises no skills.
 */
export async function getAdvertisableSkills({
  sessionId,
  compactionId,
}: {
  sessionId: string;
  compactionId?: string;
}): Promise<Skill[]> {
  const catalog = await generateToolsFromRegistry({ sessionId });
  if (!catalog.some(({ spec }) => spec.name === skillTool.llmId)) {
    return [];
  }
  return getAvailableSkillsForReminder(compactionId, sessionId);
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
 * The registered tool dispatch would run for `toolName` with `context`, or
 * undefined when there is none, the model disables it, or the session's role
 * and tags exclude it: the same predicates that build the model's catalog,
 * applied to the registrations named by `toolName`. Resolved once per call
 * and handed to the preflight, so a dispatch costs one enablement evaluation
 * per candidate and the preflight never judges the input of a tool the
 * session cannot run.
 *
 * Two MCP servers whose names sanitize alike register distinct ids under one
 * llmId. The exec selection (`--only-tools`) admits tools by id, so the
 * candidate it admits is the one the catalog advertised and the one that
 * runs; when it admits none or there is no selection, the first registration
 * runs. The resolved tool travels to every check on the dispatch path
 * (sandbox, preflight, confirmation, risk classification), so none of them
 * resolves the name again. An unselected sole candidate still resolves so
 * dispatch can word the exec refusal.
 */
export function getDispatchableTool(
  toolName: string,
  context: ToolExecutionContext | undefined
): FactoryTool | undefined {
  const { enabled, admitted } = dispatchToolPredicates(context);
  const candidates = getTUIToolRegistry()
    .getToolsByLlmId(toolName)
    .filter((tool) => enabled(tool) && admitted(tool));
  return (
    candidates.find((tool) => isToolSelectedForExec(tool.id)) ?? candidates[0]
  );
}

/** The tools this model and session can run, for wording a refusal. */
function enabledToolCatalog(
  context: ToolExecutionContext | undefined
): FactoryTool[] {
  const { enabled, admitted } = dispatchToolPredicates(context);
  return getRegisteredTuiTools().filter(enabled).filter(admitted);
}

/**
 * Admit a model call: the registration it dispatches to, resolved here and
 * nowhere later. Every check on the dispatch path (input shape, hooks,
 * sandbox, confirmation, the permission wait, execution) receives this
 * pair, so a registration that appears or changes after admission cannot
 * run under a decision made about another. A call that resolves to nothing,
 * or to a tool this session or exec selection cannot run, is refused here
 * with a thrown `MetaError` wording why, before any hook or validation sees
 * it; the enabled catalog is built only to word that refusal.
 */
export async function admitToolCall(
  toolName: string,
  context: ToolExecutionContext | undefined
): Promise<AdmittedTool> {
  await ensureTuiToolCatalogReady();
  const tool = getDispatchableTool(toolName, context);
  const allowedExecTools = getExecRuntimeConfig().getAllowedToolIds();
  const enabledCatalog = (): FactoryTool[] => enabledToolCatalog(context);

  if (!tool) {
    const retiredCronToolMessage = getRetiredCronToolMessage(toolName);
    if (retiredCronToolMessage) {
      throw new MetaError(retiredCronToolMessage, { toolName });
    }

    // ConnectorSearch is retired, but an older transcript (or stale habit)
    // may still call it. Redirect to the new flow instead of a bare
    // "unknown tool" error.
    if (toolName === TOOL_LLM_ID_CONNECTOR_SEARCH) {
      throw new MetaError(getRetiredConnectorSearchMessage(), { toolName });
    }

    // Wording only: a registered name the session cannot run gets guidance,
    // an unknown one gets suggestions.
    const registry = getTUIToolRegistry();
    const registeredTool =
      registry.getToolByLlmId(toolName) ?? registry.getTool(toolName);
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

    // Prefer the session's request-build catalog snapshot for suggestions; a
    // bare rebuild here would re-emit skill metrics and re-run the connector
    // merge just to format an error. The rebuild (with the session threaded)
    // only runs when no snapshot exists, i.e. tool search is off.
    const connectorSessionId = resolveConnectorSessionId(context?.sessionId);
    const toolSuggestionRegistry =
      getDeferredToolsForSearch(connectorSessionId);
    throw new MetaError(
      formatToolNotFoundMessage(
        [toolName],
        toolSuggestionRegistry.length > 0
          ? toolSuggestionRegistry
          : await generateToolsFromRegistry({ sessionId: connectorSessionId })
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
  return { tool, executor };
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
 * {@link denyInvalidToolInput} for the preflight, which acts on the denial
 * once per call and so owns its breadcrumb and counter. `tool` is the one
 * dispatch resolved for the call ({@link getDispatchableTool}).
 */
function denyInvalidPreflightInput(
  toolName: string,
  toolInput: Record<string, unknown>,
  inputSource: ToolInputSource,
  tool: FactoryTool
): PreToolUsePreflightDenial | undefined {
  const problem = findToolInputProblem(toolName, toolInput, tool);
  if (!problem) {
    return undefined;
  }
  reportToolInputProblem(toolName, inputSource, problem);
  return toolInputProblemDenial(problem, inputSource);
}

/**
 * The blocklist decision as a typed denial, or `undefined` when the input
 * passes. The `policy` source travels with the denial so the caller
 * stamping `tool.decision_source` cannot mistake it for a hook decision.
 */
function denyToolInputBlocklistHit(
  toolName: string,
  toolInput: Record<string, unknown>
): PreToolUsePreflightDenial | undefined {
  if (toolName !== 'Execute' || typeof toolInput.command !== 'string') {
    return undefined;
  }

  const blockedPattern = sessionConfigService.getBlockedCommandPattern(
    toolInput.command
  );
  if (!blockedPattern) {
    return undefined;
  }

  // Single intentional breadcrumb + dedicated counter so blocklist hits are
  // distinguishable in audit telemetry from hook-denies and other tool
  // errors. No command/pattern content is recorded (CMEK policy).
  logInfo('[Tool] Execute command blocked by blocklist', {
    toolName,
  });
  CustomerMetrics.addToCounter(MetricName.COMMAND_BLOCKED, 1, {
    [AttributeName.TOOL_NAME]: toolName,
  });
  return {
    kind: 'deny',
    reason: getI18n().t('common:toolExecution.blockedCommand', {
      pattern: blockedPattern,
    }),
    source: ToolDecisionSource.Policy,
  };
}

/**
 * The missing-risk-params decision as a typed denial, or `undefined` when
 * the input passes. Providers do not enforce a tool schema's `required`
 * list without strict tool use, and the runtime schema backfills an
 * omission with a HIGH-risk default, so without this check a model that
 * drops the params gets no corrective signal and every such call degrades
 * into a HIGH-risk confirmation prompt.
 *
 * Presence-only by design: a provided-but-invalid value keeps today's
 * parse-to-HIGH fallback, and full schema validation would also reject on
 * unrelated fields, a behavior change beyond this contract.
 */
export function denyExecuteMissingRiskParams(
  toolName: string,
  toolInput: Record<string, unknown>
): PreToolUsePreflightDenial | undefined {
  if (
    toolName !== TOOL_LLM_ID_EXECUTE ||
    !advertisedExecuteSchemaIncludesRiskParams()
  ) {
    return undefined;
  }

  const missingParams = EXECUTE_RISK_PARAM_KEYS.filter(
    (param) => toolInput[param] === undefined
  );
  if (missingParams.length === 0) {
    return undefined;
  }

  // Breadcrumb without command content (CMEK policy), like the blocklist
  // counterpart above.
  logInfo('[Tool] Execute call missing required risk params', {
    toolName,
  });
  const missingList = missingParams.map((param) => `"${param}"`).join(', ');
  const riskLevelList = Object.values(RiskLevel)
    .map((level) => `"${level}"`)
    .join(', ');
  return {
    kind: 'deny',
    reason:
      `${EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX}${missingParams.length > 1 ? 's' : ''} ${missingList}. ` +
      `Re-send the same command and include riskLevel (one of ${riskLevelList}).`,
    source: ToolDecisionSource.Policy,
  };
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
        resolveConfirmationAutonomyLevel(sessionExecutionContext),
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
  context?: ToolExecutionContext
): Promise<PreToolUsePreflightResult> {
  let effectiveInput = toolInput;
  let hookWarningMessage: string | undefined;
  // The hook result whose `updatedInput` was applied, if any.
  let modifyingHookResult: HookExecutionResult | undefined;
  let kind: 'proceed' | 'allow-bypass' = 'proceed';

  try {
    const { sessionExecutionContext, sessionId, transcriptPath, cwd } =
      resolveToolCallSession(context);
    const currentMode =
      sessionExecutionContext?.autonomyMode ??
      getSessionService().getCurrentAutonomyMode();
    const hookResults = await executeHooksWithDisplay(
      HookEventName.PreToolUse,
      {
        session_id: sessionId ?? 'unknown',
        transcript_path: transcriptPath,
        cwd,
        permission_mode: getPermissionModeString(currentMode),
        hook_event_name: HookEventName.PreToolUse,
        tool_name: toolName,
        tool_input: effectiveInput,
      },
      toolName,
      context
    );

    // Process hook results in priority order

    // 1. Check `continue` field first (highest priority - stops execution immediately)
    const stopResult = hookResults.find((r) => r.continue === false);
    if (stopResult) {
      const reason =
        stopResult.stopReason || 'Hook requested to stop execution';
      throw new HookStopError(reason);
    }

    // 2. Exit code 3: Abort agent entirely (highest priority for exit codes)
    const abortResult = hookResults.find((r) => r.exitCode === 3);
    logInfo('[Tool] Checking for exit code 3', {
      toolName,
      found: !!abortResult,
      exitCodes: hookResults.map((r) => r.exitCode),
    });
    if (abortResult) {
      const errorMsg = abortResult.stderr || 'Agent aborted by PreToolUse hook';
      logInfo('[Tool] Hook returned exit code 3, throwing AgentAbortError', {
        errorMessage: errorMsg,
        toolName,
        stderr: abortResult.stderr,
      });
      throw new AgentAbortError(errorMsg);
    }

    // 3. Check permissionDecision
    const permissionResult = hookResults.find(
      (r) => r.hookSpecificOutput?.permissionDecision
    );
    if (permissionResult?.hookSpecificOutput) {
      const { hookSpecificOutput } = permissionResult;
      // eslint-disable-next-line default-case -- Exhaustive switch for type safety
      switch (hookSpecificOutput.permissionDecision) {
        case 'allow': {
          kind = 'allow-bypass';
          // Auto-approve - bypass permission system
          // Apply updatedInput if provided
          if (hookSpecificOutput.updatedInput) {
            effectiveInput = {
              ...effectiveInput,
              ...hookSpecificOutput.updatedInput,
            };
            modifyingHookResult = permissionResult;
            logInfo('[Tool] Tool input modified by hook (permission decision)');
          }
          // Log reason to user but don't show to droid
          if (hookSpecificOutput.permissionDecisionReason) {
            logInfo('[Tool] Tool auto-approved by hook', {
              reason: hookSpecificOutput.permissionDecisionReason,
            });
          }
          // Continue with tool execution (no throw)
          break;
        }
        case 'deny': {
          // Block tool execution, show reason to droid
          const denyReason =
            hookSpecificOutput.permissionDecisionReason ||
            'Tool execution denied by hook';
          return { kind: 'deny', reason: denyReason };
        }
        case 'ask':
          // Prompt user for confirmation
          // For now, log and let normal permission flow handle it
          logInfo('[Tool] Hook requested user confirmation', {
            reason: hookSpecificOutput.permissionDecisionReason,
          });
          break;
        // No default case - exhaustive check ensures all cases are handled
        // TypeScript will error if a new permissionDecision value is added
      }
    }

    // 5. Exit code 2: Block tool execution
    const blockingResult = hookResults.find((r) => r.exitCode === 2);
    logInfo('[Tool] Checking for exit code 2', {
      toolName,
      found: !!blockingResult,
      exitCodes: hookResults.map((r) => r.exitCode),
    });
    if (blockingResult) {
      const errorMsg =
        blockingResult.stderr || 'Tool execution blocked by hook';
      logInfo(
        '[Tool] Hook returned exit code 2, throwing ToolExecutionControlError',
        {
          errorMessage: errorMsg,
          toolName,
          stderr: blockingResult.stderr,
        }
      );
      return { kind: 'deny', reason: errorMsg };
    }

    // 6. Apply updatedInput if provided and not already applied
    const updateInputResult = hookResults.find(
      (r) => r.hookSpecificOutput?.updatedInput
    );
    if (
      updateInputResult?.hookSpecificOutput?.updatedInput &&
      !permissionResult?.hookSpecificOutput?.updatedInput
    ) {
      effectiveInput = {
        ...effectiveInput,
        ...updateInputResult.hookSpecificOutput.updatedInput,
      };
      modifyingHookResult = updateInputResult;
      logInfo('[Tool] Tool input modified by hook (updated input result)');
    }

    // 7. Display systemMessage if provided
    const systemMsgResult = hookResults.find((r) => r.systemMessage);
    if (systemMsgResult) {
      logInfo('[Tool] Hook system message', {
        message: systemMsgResult.systemMessage,
      });
    }

    // 8. Exit code 1: Non-blocking error, show to user but continue
    const errorResult = hookResults.find((r) => r.exitCode === 1);
    if (errorResult && errorResult.stderr) {
      logInfo('[Tool] PreToolUse hook warning', {
        stderr: errorResult.stderr,
      });
      // Store the warning to prepend to tool result
      hookWarningMessage = errorResult.stderr;
    }

    if (modifyingHookResult) {
      if (!modifyingHookResult.preserveRiskLevel) {
        const sanitizedInput = discardStaleRiskLabelForModifiedExecute(
          toolName,
          toolInput,
          effectiveInput
        );
        if (sanitizedInput !== effectiveInput) {
          effectiveInput = sanitizedInput;
        }
      }
      // Reject a malformed rewrite before the sandbox can prompt for it.
      const invalidRewriteDenial = denyInvalidPreflightInput(
        toolName,
        effectiveInput,
        ToolInputSource.Hook,
        tool
      );
      if (invalidRewriteDenial) return invalidRewriteDenial;
      // A blocklist hit on a hook-rewritten command is still a command-policy
      // decision, so it is reported as a typed denial rather than a throw.
      const blocklistDenial = denyToolInputBlocklistHit(
        toolName,
        effectiveInput
      );
      if (blocklistDenial) return blocklistDenial;
      await enforceSandboxForHookModifiedInput(
        toolName,
        effectiveInput,
        tool,
        context
      );
    }
  } catch (error) {
    // Re-throw tool execution control errors by checking error.name property
    // Using error.name is more reliable than instanceof for bundled code
    if (error instanceof Error) {
      const errorName = error.name;
      if (
        errorName === 'ToolExecutionControlError' ||
        errorName === 'HookExecutionError' ||
        errorName === 'HookStopError' ||
        errorName === 'AgentAbortError' ||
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

  return { kind, effectiveInput, hookWarningMessage };
}

interface SingleToolPolicyPreflightParams {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The tool dispatch resolved for the call; see {@link getDispatchableTool}. */
  tool: FactoryTool;
  context?: ToolExecutionContext;
}

interface SpecModePolicyScope {
  isSpecMode: boolean;
  workingDirectory: string;
}

/**
 * The per-file operations a file-writing tool call performs, or undefined
 * when the call is not a file write this policy understands.
 */
function getFileWriteEntries(
  toolName: string,
  toolInput: Record<string, unknown>
): PatchFileEntry[] | undefined {
  if (toolName === 'Create' || toolName === 'Edit') {
    return typeof toolInput.file_path === 'string'
      ? [
          {
            filePath: toolInput.file_path,
            operation:
              toolName === 'Create'
                ? FileOperation.Create
                : FileOperation.Update,
          },
        ]
      : undefined;
  }
  if (toolName !== 'ApplyPatch' || typeof toolInput.input !== 'string') {
    return undefined;
  }
  try {
    // Authorize the same normalized patch that the executor parses.
    const hunks = splitPatchHunks(normalizeToLF(toolInput.input), {
      strict: true,
    });
    return hunks.length > 0 ? hunks : undefined;
  } catch {
    return undefined;
  }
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
 * Spec Mode blocks native file edits outside `.factory/specs` unless Mission
 * planning owns the session. Direct and Script dispatch share this check;
 * `scope` defaults to the active session.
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
  if (!FILE_MOD_TOOL_IDS.has(toolId)) return true;

  // ApplyPatch carries its targets inside the patch text, so every source and
  // move destination must be a spec document.
  const targetPaths =
    toolId === applyPatchCliTool.id
      ? getFileWriteEntries('ApplyPatch', toolInput)?.flatMap(
          ({ filePath, moveTo }) => (moveTo ? [filePath, moveTo] : [filePath])
        )
      : typeof toolInput.file_path === 'string' && toolInput.file_path
        ? [toolInput.file_path]
        : undefined;
  if (!targetPaths?.length) return false;
  return targetPaths.every((filePath) =>
    isSpecDocumentPath(workingDirectory, filePath)
  );
}

/**
 * Run the policy gates that every single tool call reaches before sandbox
 * approval and confirmation. Callers may retain their existing batch UX by
 * consuming the returned preflight before they request permission.
 *
 * Command policy runs in a fixed order — input shape (the tool's schema),
 * then the blocklist, then the missing-risk-params denial — and all precede
 * hooks on the first pass. `runPreToolUsePreflight` re-checks input shape on
 * a hook rewrite before its blocklist and sandbox checks, so neither a
 * sandbox prompt nor confirmation sees a call the executor would reject.
 * Owning that order here keeps every dispatch path (direct, Script, and any
 * future one) on the same contract without restating it at each call site.
 */
export async function runSingleToolPolicyPreflight({
  toolName,
  toolInput,
  tool,
  context,
}: SingleToolPolicyPreflightParams): Promise<PreToolUsePreflightResult> {
  const suppliedPreflight = context?.preToolUsePreflight;
  // The blocklist re-runs even on the second pass (supplied preflight):
  // callers re-derive the executed input between passes, so the string
  // about to run must be re-checked. The missing-risk-params check is a
  // model-authoring contract enforced once at the dispatch boundary: after
  // a hook rewrite the stale-label discard legitimately strips the param,
  // and re-checking would deny a call the user already approved.
  const policyDenial =
    denyInvalidPreflightInput(
      toolName,
      toolInput,
      ToolInputSource.Model,
      tool
    ) ??
    denyToolInputBlocklistHit(toolName, toolInput) ??
    (suppliedPreflight
      ? undefined
      : denyExecuteMissingRiskParams(toolName, toolInput));
  if (policyDenial) {
    return policyDenial;
  }
  const preflight =
    suppliedPreflight ??
    (await runPreToolUsePreflight(toolName, toolInput, tool, context));
  if (context?.abortSignal?.aborted) {
    throw new ToolAbortError();
  }
  return preflight;
}

interface ToolExecutionParams {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The registration {@link admitToolCall} admitted for this call. */
  admitted: AdmittedTool;
  context?: ToolExecutionContext;
  resultDestination: 'model' | 'program';
}

/**
 * Content blocks cross the same seam as a string: the text they carry, joined
 * as `formatMcpResult` joins text parts, is bounded with the tool's budget.
 * Within budget the blocks pass through as they are. Over it, one text block
 * holds the bounded text where the first text block stood, the media blocks
 * stay in order, and the other text blocks go: their text is in the whole the
 * notice names.
 */
async function boundContentBlocks(
  blocks: Exclude<ToolResultContent, string>,
  ctx: Parameters<typeof boundModelResult>[1]
): Promise<ToolResultContent> {
  const joined = blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n');
  const bounded = await boundModelResult(joined, ctx);
  if (bounded === joined) return blocks;
  let placed = false;
  return blocks.flatMap((block): typeof blocks => {
    if (block.type !== 'text') return [block];
    if (placed) return [];
    placed = true;
    return [{ ...block, text: bounded }];
  });
}

// Execute an admitted call through the executor admitted with it.
async function executeToolWithResultDestination({
  toolName,
  toolInput: initialToolInput,
  admitted: { tool, executor },
  context,
  resultDestination,
}: ToolExecutionParams): Promise<ToolExecutionResult> {
  await waitForSandboxInitialization();

  let toolInput = initialToolInput;
  const executionDecision = getExecutionPolicy().decideToolExecution({
    toolUseId: context?.toolCallId ?? '',
    toolName,
    toolInput,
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
    return { value: executionDecision.content };
  }
  // Live decision: execute for real, with any policy-rewritten input (replay
  // retargets a recorded Task resume at the live child session).
  toolInput = executionDecision.toolInput;

  const baseDependencies = context?.baseDependencies;
  // Deferred until a call is accepted for execution, so denied, unresolved,
  // or not-permitted calls never inflate the per-turn tool-call metrics.
  const turnMetricsParams = {
    sessionId: context?.sessionId ?? baseDependencies?.sessionId,
    toolName,
    surface:
      resultDestination === 'program'
        ? ('script' as const)
        : ('direct' as const),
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
    context,
  });
  if (preflight.kind === 'deny') {
    throw new ToolExecutionControlError(preflight.reason);
  }
  toolInput = preflight.effectiveInput;
  const { hookWarningMessage } = preflight;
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

  // Prepare dependencies. Durable program callers keep the dependencies from
  // their owning session so execution does not drift to whichever interactive
  // session happens to be active later.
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
      const currentReasoningEffort = sessionService.getReasoningEffort();
      const modelConfig = getTuiModelConfig(currentModelId);
      return {
        id: currentModelId as ModelID,
        reasoningEffort: currentReasoningEffort,
        modelProvider: modelConfig.modelProvider,
      } satisfies Pick<LLMModel, 'id' | 'modelProvider' | 'reasoningEffort'>;
    })();

  // Note: CLI doesn't have all the dependencies that web has (sessionAgentConfig, etc.)
  // so we use a type assertion here. The core fields needed for CLI tool execution are provided.
  const dependencies: CliClientToolDependencies = {
    ...baseDependencies,
    sessionId:
      context?.sessionId ||
      baseDependencies?.sessionId ||
      sessionService.getCurrentSessionId() ||
      'unknown',
    workingDirectoryFullPath:
      baseDependencies?.workingDirectoryFullPath ?? getAgentWorkingDirectory(),
    ideClient: context?.ideClient ?? baseDependencies?.ideClient,
    programmaticExecution: resultDestination === 'program' ? true : undefined,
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
    scriptConfirmation:
      context?.scriptConfirmation ?? baseDependencies?.scriptConfirmation,
    exitSpecModeComment:
      context?.exitSpecModeComment ?? baseDependencies?.exitSpecModeComment,
    editedSpecContent:
      context?.editedSpecContent ?? baseDependencies?.editedSpecContent,
    missionProposalComment:
      context?.missionProposalComment ??
      baseDependencies?.missionProposalComment,
    onSideEffectCommitted:
      context?.onSideEffectCommitted ?? baseDependencies?.onSideEffectCommitted,
    onRespondedBy: context?.onRespondedBy ?? baseDependencies?.onRespondedBy,
    onCancellationResultClaimed:
      context?.onCancellationResultClaimed ??
      baseDependencies?.onCancellationResultClaimed,
    toolResultPublicationAborted:
      context?.toolResultPublicationAborted ??
      baseDependencies?.toolResultPublicationAborted,
    sandboxScopedReadPaths:
      context?.sandboxScopedReadPaths ??
      baseDependencies?.sandboxScopedReadPaths,
    requestPermissionFn:
      context?.requestPermissionFn ?? baseDependencies?.requestPermissionFn,
    requestPermissionDecisionSource:
      context?.requestPermissionDecisionSource ??
      baseDependencies?.requestPermissionDecisionSource,
    structuredOutputObligation:
      context?.structuredOutputObligation ??
      baseDependencies?.structuredOutputObligation,
  };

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
  context?.onExecutionStarted?.();
  const generator = executor.execute(dependencies, toolInput);
  let result: unknown;
  let userValue: string | undefined;
  let whole: string | undefined;
  let llmReminders: string[] | undefined;
  try {
    ({
      value: result,
      userValue,
      whole,
      llmReminders,
    } = await executeToolGenerator(generator, context?.onToolUpdate));
  } catch (error) {
    recordFailureForTurnMetrics(error);
    if (resultDestination === 'model' && error instanceof ToolFeedbackError) {
      throw await boundToolFeedbackError(error, {
        toolId: tool.id,
        toolCallId: context?.toolCallId || 'unknown',
        tool,
      });
    }
    throw error;
  }
  // Runs on the raw result before any destination-specific shaping so program
  // callers, whose results never reach the model, are covered too. Detectors
  // read the text a direct call shows, which a data result carries separately.
  recordSessionArtifactsFromToolResult({
    sessionId: dependencies.sessionId,
    toolId: tool.id,
    toolInput,
    result: userValue ?? result,
    toolCallId: dependencies.toolCallId,
  });

  // The PreToolUse warning leads the text each reader sees. A data result
  // keeps its shape; its display text carries the warning instead.
  const withHookWarning = (text: string): string =>
    hookWarningMessage ? `${hookWarningMessage}\n\n${text}` : text;
  // A stored result that cannot lead with the warning (JSON, content blocks)
  // leaves it to the model text, and the user reads it in a notice beside
  // the result.
  const showHookWarningBesideResult = () => {
    if (!hookWarningMessage) return;
    context?.updateAction?.({
      type: 'ADD_MESSAGE',
      role: MessageRole.System,
      content: `${getI18n().t('common:hooks.postToolUseWarningPrefix')} ${hookWarningMessage}`,
      options: { visibility: MessageVisibility.UserOnly },
    });
  };
  // Guidance a tool attaches for the model alone follows its text as reminder
  // blocks, each body escaped so a path or file name cannot close one early.
  const withLlmReminders = (text: string): string =>
    (llmReminders ?? []).reduce(
      (composed, body) =>
        `${composed}\n\n${wrapInSystemReminder(escapeUserMessageSystemTags(body))}`,
      text
    );
  // The stored text is what a transcript shows; the model reads it followed
  // by the guidance, which never joins the stored text.
  const withModelText = (value: string) =>
    llmReminders?.length
      ? { value, modelContent: withLlmReminders(value) }
      : { value };
  // A model text is a string that replaces what it travels beside, so blocks
  // (images, documents) and a program's data have nowhere to carry guidance.
  const reportUncarriedReminders = () => {
    if (!llmReminders?.length) return;
    logException(
      new MetaError(
        'A tool attached model-only reminders to a result that cannot carry them',
        { toolId: tool.id }
      ),
      '[Tool] Model-only reminders dropped',
      { toolId: tool.id }
    );
  };
  if (hookWarningMessage && userValue !== undefined) {
    userValue = withHookWarning(userValue);
  }

  // A tool with a formatter (Edit, Create, ApplyPatch) stores its declared
  // JSON as it is for the UI, SDK clients and the file-change renderers; the
  // model and a program both read the formatter's text for it, warning first,
  // so the warning never joins the JSON.
  const projected =
    tool.outputTransform !== undefined &&
    (typeof result === 'string' || isRecord(result))
      ? projectToolResult(tool, result)
      : undefined;
  const declared =
    projected === undefined
      ? undefined
      : typeof result === 'string'
        ? result
        : JSON.stringify(result);

  // Program results go straight to the calling runtime rather than the model
  // context. The Repl bridge applies its own serialization and memory bounds.
  // The program reads the tool's value alone; the warning and the reminders
  // are the model's, and the Script surfaces them beside its output.
  if (resultDestination === 'program') {
    const forModel = [
      ...(hookWarningMessage ? [hookWarningMessage] : []),
      ...(llmReminders ?? []),
    ];
    const owed = forModel.length > 0 ? { llmReminders: forModel } : {};
    if (projected !== undefined) {
      showHookWarningBesideResult();
      return { value: projected, userValue: declared, ...owed };
    }
    // The row shows what a direct call stores: the warning leads its text.
    const rowText =
      userValue ??
      (hookWarningMessage && typeof result === 'string'
        ? withHookWarning(result)
        : undefined);
    if (rowText === undefined) showHookWarningBesideResult();
    return { value: result, userValue: rowText, ...owed };
  }

  const bound = {
    toolId: tool.id,
    toolCallId: context?.toolCallId || 'unknown',
    tool,
    whole,
  };

  if (projected !== undefined) {
    showHookWarningBesideResult();
    // The model's text is bounded with the warning already in it, so a
    // cut's artifact holds the whole text the model was meant to read.
    return {
      value: declared,
      modelContent: withLlmReminders(
        await boundModelResult(withHookWarning(projected), bound)
      ),
    };
  }

  // A tool that yields data (WebSearch, FetchUrl, Slack) gives the model the
  // text beside it; the warning is already in that text.
  if (userValue !== undefined) {
    return withModelText(await boundModelResult(userValue, bound));
  }

  // Check if result is already Anthropic-compatible content blocks
  if (Array.isArray(result) && result.length > 0) {
    const isContentBlocks = result.every(
      (item) =>
        typeof item === 'object' &&
        'type' in item &&
        (item.type === 'text' ||
          (item.type === 'image' && 'source' in item) ||
          (item.type === 'document' && 'source' in item))
    );
    if (isContentBlocks) {
      reportUncarriedReminders();
      // Blocks have no model text of their own, so the warning leads the
      // first text block, which both readers see.
      if (hookWarningMessage && result[0].type === 'text') {
        result[0] = { ...result[0], text: withHookWarning(result[0].text) };
      }
      return {
        value: await boundContentBlocks(
          result satisfies ToolResultContent,
          bound
        ),
      };
    }
  }

  // Backward compatible: stringify non-structured results
  if (typeof result === 'string') {
    // The warning and reminders join after the seam: a tool that composes its
    // result to its budget (Execute) must not be cut again for their bytes.
    // The warning is meant for the user, so the stored text carries it too.
    return withModelText(
      withHookWarning(await boundModelResult(result, bound))
    );
  }
  let json: string;
  try {
    json = JSON.stringify(result);
  } catch {
    json = String(result);
  }
  if (!hookWarningMessage) return withModelText(json);
  showHookWarningBesideResult();
  return {
    value: json,
    modelContent: withLlmReminders(withHookWarning(json)),
  };
}

/**
 * A direct call's stored result: `content` as its UI, SDK and transcript
 * readers see it and, when the model must read other text (a formatted
 * result's, guidance for the model alone, or a warning that stored JSON cannot
 * carry), the bounded text the model reads in its place.
 */
export async function executeTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  admitted: AdmittedTool,
  context?: ToolExecutionContext
): Promise<{ content: ToolResultContent; modelContent?: string }> {
  const { value, modelContent } = await executeToolWithResultDestination({
    toolName,
    toolInput,
    admitted,
    context,
    resultDestination: 'model',
  });
  return {
    content: value as ToolResultContent,
    ...(modelContent === undefined ? {} : { modelContent }),
  };
}

interface ProgramToolResultValidationOptions {
  maxResultBytes?: number;
  maxResultSizeDescription?: string;
  resultDescription?: string;
}

interface ProgramToolResultValidationParams extends ProgramToolResultValidationOptions {
  result: unknown;
  toolName: string;
}

interface ProgramToolExecutionParams extends ProgramToolResultValidationOptions {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The registration {@link admitToolCall} admitted for this call. */
  admitted: AdmittedTool;
  context: ToolExecutionContext;
}

/** Enforce the serialization and memory bounds for a program-owned result. */
function validateProgramToolResult({
  result,
  toolName,
  maxResultBytes,
  maxResultSizeDescription,
  resultDescription = 'Program tool result',
}: ProgramToolResultValidationParams): unknown {
  if (maxResultBytes === undefined || result === undefined) {
    return result;
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(result);
  } catch (error) {
    throw new ToolExecutionControlError(
      `${resultDescription} is not JSON-serializable`,
      { cause: error, toolName }
    );
  }
  if (serialized === undefined) {
    throw new ToolExecutionControlError(
      `${resultDescription} is not JSON-serializable`,
      { toolName }
    );
  }
  if (Buffer.byteLength(serialized) > maxResultBytes) {
    const sizeDescription =
      maxResultSizeDescription ?? `${maxResultBytes} byte`;
    throw new ToolExecutionControlError(
      `${resultDescription} exceeds the ${sizeDescription} limit`,
      { toolName }
    );
  }
  return result;
}

/**
 * Run a tool for an internal program rather than for the model's context.
 *
 * The call uses the same dispatch and policy pipeline as `executeTool`, while
 * allowing executors such as Execute and Task to provide program-safe failure,
 * recovery, and structured-result semantics. Model-facing truncation and
 * stringification are skipped; the Repl bridge applies its own memory bound.
 * Never reachable from an LLM-supplied argument.
 */
export async function executeToolForProgram({
  toolName,
  toolInput,
  admitted,
  context,
  ...validation
}: ProgramToolExecutionParams): Promise<ToolExecutionResult> {
  try {
    const result = await executeToolWithResultDestination({
      toolName,
      toolInput,
      admitted,
      context,
      resultDestination: 'program',
    });
    validateProgramToolResult({
      result: result.value,
      toolName,
      ...validation,
    });
    return result;
  } catch (error) {
    if (error instanceof ToolFeedbackError) {
      validateProgramToolResult({
        result: {
          llmError: error.message,
          userError: error.userMessage,
          errorType: error.errorType,
        },
        toolName,
        ...validation,
      });
    }
    throw error;
  }
}
