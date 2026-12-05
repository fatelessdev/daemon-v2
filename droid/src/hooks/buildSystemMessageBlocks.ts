import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { MissionV2SessionKind } from '@factory/common/session';
import { ONE_HOUR_CACHE_CONTROL } from '@factory/droid-core/llms/client/constants';
import { createAutomationCliTool } from '@factory/droid-core/tools/definitions';
import { isMissionV2Lead } from '@factory/droid-sdk-core/protocol/session';
import {
  TextBlock,
  CacheLabel,
  MessageContentBlockType,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  DROID_TOOL_NAMES,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_TASK,
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { getCachedPrincipalKind } from '@factory/runtime/auth';
import {
  findClosestModelId,
  getLLMConfig,
  ModelSystemPromptReminder,
} from '@factory/utils/llm';
import {
  getMissionV2SessionTagMetadata,
  hasExecSessionTag,
  isInMissionV2Session,
  isMissionV2LedgerOn,
} from '@factory/utils/session';

import { usesClaudeProgressUpdateCadence } from '@/agent/progressUpdateCadence';
import { compressTriggerFromEnv } from '@/core/compressArms';
import { CONTEXT_COMPRESSION_GUIDANCE } from '@/core/constants';
import { isSearchSessionsToolEnabled } from '@/feature-flags/service';
import {
  ANTHROPIC_PROSE_GUIDANCE,
  ASK_USER_GUIDANCE,
  BOUNDED_VALIDATION_REMINDER,
  CLAUDE_PROGRESS_UPDATE_CADENCE_GUIDANCE,
  IMPLEMENTATION_AND_VALIDATION_GUIDANCE,
  PARALLEL_TOOL_CALL_GUIDANCE,
  PROGRESS_NOTE_GUIDANCE,
  SCRIPT_ONLY_TOOL_CALL_GUIDANCE,
  SECRETS_GUIDANCE,
  SERVICE_ACCOUNT_CONNECTOR_GUIDANCE,
  SOL_TASK_REMINDER,
  TODO_BATCHING_GUIDANCE,
  TODO_TOOL_GUIDANCE,
  USER_WORK_GUIDANCE,
  WORKSTREAM_USER_WORK_GUIDANCE,
  WORKSTREAM_PR_COMMENT_GUIDANCE,
} from '@/hooks/constants';
import {
  riskLevelNudgeForGemini,
  specModeNudgeForGemini,
  toolPreferenceNudgeForGemini,
} from '@/hooks/geminiSystemPrompt';
import { noUnnecessaryCommentsSpec } from '@/hooks/opus47SystemPrompt';
import { getSystemPrompt } from '@/hooks/systemPrompt';
import { isFusionActive } from '@/models/fusion';
import { buildFusionLeadPrompt } from '@/models/fusionSidekick';
import {
  areSubagentsAllowedInScripts,
  getEffectiveToolExecutionMode,
} from '@/repl/settings';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getLocalMachineName } from '@/services/machines/utils';
import {
  getActiveMigrationRecord,
  getMigrationInstructions,
} from '@/services/migration/store';
import { isWorkstreamDocCollabM2Enabled } from '@/services/mission/missionV2Access';
import {
  getMissionV2AgentSessionIdentity,
  getMissionV2EvidenceGuidance,
  getMissionV2RoleGuidance,
} from '@/services/mission/prompts';
import {
  getHackbotIdentityBlock,
  getHackbotRoleGuidance,
  omitsWorkstreamExtras,
} from '@/services/mission-v2/profile';
import { isTopLevelSessionAgent } from '@/services/mission-v2/session';
import { getSessionService } from '@/services/SessionService';
import { MISSION_SHARED_FOLDER_GUIDANCE } from '@/services/space-sync/constants';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { getBuiltinSkillDefinitions } from '@/skills/builtin/builtinSkillDefinitions';
import { getTUIToolRegistry } from '@/tools/registry';
import { getSessionEvidenceDir } from '@/utils/factoryPaths';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { BuildSystemMessageRequest } from '@factory/droid-core/llms/client/types';
import type { SystemPromptConfig } from '@factory/droid-sdk-core/protocol/session';

/**
 * The base prompt as a workstream role reads it. An orchestrator delegates
 * the work, so it drops the implementation and validation rules but keeps the
 * user-work and secrets rules, since it can still edit files. Its agents may
 * share its checkout, and the user-work rule names their work; an agent on a
 * computer created for it from a Factory Environment shares it with no one
 * and drops the rule. An agent's brief says when to use AskUser, so it drops
 * the base AskUser rule. Text the prompt doesn't contain, as in a replaced
 * prompt, is left as it is.
 */
function adaptBasePromptToMissionV2Role(
  prompt: string,
  identity: MissionV2SessionTagMetadata | undefined
): string {
  switch (identity?.kind) {
    case MissionV2SessionKind.Orchestrator:
      return prompt.replace(
        `\n\n${IMPLEMENTATION_AND_VALIDATION_GUIDANCE}`,
        `\n${WORKSTREAM_USER_WORK_GUIDANCE}\n${SECRETS_GUIDANCE}`
      );
    case MissionV2SessionKind.Agent:
      return prompt
        .replace(
          `${USER_WORK_GUIDANCE}\n`,
          identity.templateId ? '' : `${WORKSTREAM_USER_WORK_GUIDANCE}\n`
        )
        .replace(`\n${ASK_USER_GUIDANCE}`, '');
    default:
      return prompt;
  }
}

const ASTRA_AUTONOMY_REMINDER =
  'Work autonomously: make reasonable in-scope assumptions and continue unless a consequential ambiguity blocks you.';

interface SystemPromptOverrideInputs {
  systemPrompt?: SystemPromptConfig;
  systemPromptOverride?: string;
  appendSystemPrompt?: string | null;
}

/**
 * Resolves the behavioral prompt in precedence order: replacement or runtime
 * base, preset append, then the legacy CLI append.
 */
export function resolveSystemPromptOverride(
  inputs: SystemPromptOverrideInputs & { systemPromptOverride: string }
): string;
export function resolveSystemPromptOverride(
  inputs: SystemPromptOverrideInputs
): string | undefined;
export function resolveSystemPromptOverride({
  systemPrompt,
  systemPromptOverride,
  appendSystemPrompt,
}: SystemPromptOverrideInputs): string | undefined {
  const basePrompt =
    typeof systemPrompt === 'string' ? systemPrompt : systemPromptOverride;

  const appendedPrompts: string[] = [];
  if (typeof systemPrompt === 'object') {
    appendedPrompts.push(systemPrompt.append);
  }
  if (appendSystemPrompt) {
    appendedPrompts.push(appendSystemPrompt);
  }

  if (appendedPrompts.length === 0) {
    return basePrompt;
  }

  return [basePrompt ?? getSystemPrompt(), ...appendedPrompts].join('\n\n');
}

/**
 * Resolves parent prompt text to append to a Task subagent's prompt from a
 * session's settings, reading prompt and opt-in toggle together so callers
 * cannot supply one without the other. Preset appends always apply; a
 * replacement string applies only when opted in and non-blank (guards
 * unvalidated `.settings.json` reads).
 */
export function resolveSubagentSystemPromptAppend(
  session: {
    getSystemPrompt(): SystemPromptConfig | undefined;
    getSubagentsInheritSystemPrompt(): boolean | undefined;
  } = getSessionService()
): string | undefined {
  const systemPrompt = session.getSystemPrompt();
  if (typeof systemPrompt === 'object') {
    return systemPrompt.append;
  }
  if (
    typeof systemPrompt === 'string' &&
    session.getSubagentsInheritSystemPrompt() === true &&
    /\S/.test(systemPrompt)
  ) {
    return systemPrompt;
  }
  return undefined;
}

/**
 * Session-scoped variant of {@link resolveSystemPromptOverride}: reads the
 * persisted custom prompt and the CLI `--append-system-prompt` flag itself so
 * call sites only supply the runtime base and cannot forget either input.
 */
export function resolveSessionSystemPrompt(
  basePrompt?: string
): string | undefined {
  return resolveSystemPromptOverride({
    systemPrompt: getSessionService().getSystemPrompt(),
    systemPromptOverride: basePrompt,
    appendSystemPrompt: getExecRuntimeConfig().getAppendSystemPrompt(),
  });
}

/**
 * Build system message blocks for LLM requests.
 * This is the core logic extracted from createSystemMessage for testability.
 */

export function buildSystemMessageBlocks({
  modelId,
  modelProvider,
  tools,
  systemPromptOverride,
  outputStylePrompt,
  personalInstructions,
}: BuildSystemMessageRequest): (TextBlock & CacheLabel)[] {
  const todoWriteAvailable = tools.some(
    (tool) => tool.name === TOOL_LLM_ID_TODO_WRITE
  );
  // Resolved per request because runtime overrides (such as the Script worker
  // being unavailable) can change the effective mode mid-session.
  const toolExecutionMode = getEffectiveToolExecutionMode();

  let modelConfig: ReturnType<typeof getLLMConfig> | undefined;
  const registryModelId = modelId ? findClosestModelId(modelId) : undefined;
  if (registryModelId) {
    try {
      modelConfig = getLLMConfig({ modelId: registryModelId });
    } catch (err) {
      logWarn(
        '[Agent] No registry config for model, skipping prompt additions',
        { modelId, cause: err }
      );
    }
  }
  const promptReminders = new Set(modelConfig?.systemPromptReminders);
  const sessionService = getSessionService();
  const sessionTags = sessionService.getCurrentSessionTags();
  const missionIdentity = getMissionV2SessionTagMetadata(sessionTags);
  const sessionId = sessionService.getCurrentSessionId();
  // The lead rules direct work through the Task tool, so they only apply
  // when this request can call it, either directly or from inside Script when
  // Script-only mode moves Task off the top level.
  const taskIsTopLevel = tools.some((tool) => tool.name === TOOL_LLM_ID_TASK);
  const fusionLead =
    isFusionActive(sessionService) &&
    (taskIsTopLevel ||
      (tools.some((tool) => tool.name === TOOL_LLM_ID_SCRIPT) &&
        areSubagentsAllowedInScripts()));
  const baseSystemPrompt = adaptBasePromptToMissionV2Role(
    systemPromptOverride ?? getSystemPrompt(),
    missionIdentity
  );
  const systemPrompt =
    !hasExecSessionTag(sessionTags) &&
    usesClaudeProgressUpdateCadence(modelConfig?.provider, modelProvider) &&
    baseSystemPrompt.includes(PROGRESS_NOTE_GUIDANCE)
      ? baseSystemPrompt.replace(
          PROGRESS_NOTE_GUIDANCE,
          CLAUDE_PROGRESS_UPDATE_CADENCE_GUIDANCE
        )
      : baseSystemPrompt;

  const systemMessageBlocks: (TextBlock & CacheLabel)[] = [
    {
      type: MessageContentBlockType.Text,
      // Must stay the first block with this exact prefix: the LLM proxy 403s
      // any request whose extracted system prompt does not start with it.
      // Only a custom model, which bypasses the proxy, may replace it.
      text: getHackbotIdentityBlock(modelId) ?? YOU_ARE_DROID_SYSTEM_PROMPT,
    },
    {
      type: MessageContentBlockType.Text,
      text: promptReminders.has(ModelSystemPromptReminder.PlainProse)
        ? `${systemPrompt}\n\n${ANTHROPIC_PROSE_GUIDANCE}`
        : systemPrompt,
    },
  ];

  const pushBlock = (text: string): void => {
    systemMessageBlocks.push({
      type: MessageContentBlockType.Text,
      text,
    });
  };

  if (sessionId && getActiveMigrationRecord(sessionId)) {
    pushBlock(getMigrationInstructions(sessionId));
  }
  let sessionIdentity: string | undefined;
  let evidenceGuidance: string | undefined;
  if (missionIdentity) {
    // A side chat speaks as the main session it was forked from, so it takes
    // that session's id rather than its own.
    const sideChatSourceId = isSideChatSession()
      ? sessionService.getBtwSourceSessionId()
      : undefined;
    const topLevelAgent = isTopLevelSessionAgent(missionIdentity, sessionTags);
    const machinesBaseline = isMissionV2Lead(missionIdentity)
      ? sessionService.getMissionMachinesPromptBaseline()
      : undefined;
    const localMachineName = isMissionV2Lead(missionIdentity)
      ? getLocalMachineName()
      : undefined;
    const roleGuidanceOptions = {
        machinesBaseline,
        localMachineName,
        searchSessions: isSearchSessionsToolEnabled(),
        oneMachine: getSpaceSyncService().isOneMachineOrchestrator(
          sessionId ?? missionIdentity.missionId,
          sessionTags
        ),
        workstreamTasks: sessionService.getWorkstreamTasks(),
        docCollab: isWorkstreamDocCollabM2Enabled(),
        // Only the native tool: an editor's can hold the name where the
        // native one isn't registered, as in Airgap Mode.
        automations:
          tools.some(
            (tool) => tool.name === DROID_TOOL_NAMES.CreateAutomation
          ) &&
          getTUIToolRegistry().getToolByLlmId(DROID_TOOL_NAMES.CreateAutomation)
            ?.id === createAutomationCliTool.id,
        topLevelAgent,
      };
    pushBlock(
      getHackbotRoleGuidance(missionIdentity, roleGuidanceOptions) ??
        getMissionV2RoleGuidance(missionIdentity, roleGuidanceOptions)
    );
    const ownSessionId = sideChatSourceId ?? sessionId ?? undefined;
    sessionIdentity = getMissionV2AgentSessionIdentity(
      missionIdentity,
      ownSessionId,
      { topLevelAgent }
    );
    evidenceGuidance = ownSessionId
      ? getMissionV2EvidenceGuidance(missionIdentity, {
          evidenceDir: getSessionEvidenceDir(ownSessionId),
          sessionId: ownSessionId,
        })
      : undefined;
    const omitExtras = omitsWorkstreamExtras();
    if (isMissionV2LedgerOn(missionIdentity) && !omitExtras) {
      pushBlock(getBuiltinSkillDefinitions().missionLedger.systemPrompt);
    }
    // The guidance has agents change the folder through shell commands, which
    // a top-level session cannot run.
    // Daemon (Hackbot ADR-0003): a detached agent has no shared folder, and a
    // Hackbot HQ session leaves the folder guidance out (omitsWorkstreamExtras).
    if (
      missionIdentity.kind !== MissionV2SessionKind.TopLevel &&
      !omitExtras &&
      !(
        missionIdentity.kind === MissionV2SessionKind.Agent &&
        missionIdentity.detachedSpace
      )
    ) {
      pushBlock(MISSION_SHARED_FOLDER_GUIDANCE);
    }
  }
  if (isInMissionV2Session(sessionTags)) {
    pushBlock(WORKSTREAM_PR_COMMENT_GUIDANCE);
  }

  if (fusionLead) {
    pushBlock(buildFusionLeadPrompt({ taskIsTopLevel }));
  }

  // Block text carries content only. Separation between blocks belongs to the
  // provider send path, which is the only layer that knows whether the target
  // API joins them or concatenates them bare.
  if (todoWriteAvailable) {
    pushBlock(TODO_TOOL_GUIDANCE[toolExecutionMode]);
    if (modelConfig?.systemPromptAdditions?.batchTodoWrite) {
      pushBlock(TODO_BATCHING_GUIDANCE[toolExecutionMode]);
    }
  }

  if (compressTriggerFromEnv() !== undefined) {
    pushBlock(CONTEXT_COMPRESSION_GUIDANCE);
  }

  if (getCachedPrincipalKind() === 'service') {
    pushBlock(SERVICE_ACCOUNT_CONNECTOR_GUIDANCE);
  }

  if (promptReminders.has(ModelSystemPromptReminder.NoComments)) {
    pushBlock(noUnnecessaryCommentsSpec());
  }
  // Dropped in Script mode, like buildToolGuidance's batching bullet: the
  // Script description owns how independent nested calls start together.
  if (
    promptReminders.has(ModelSystemPromptReminder.ParallelToolCalls) &&
    toolExecutionMode !== ToolExecutionMode.ScriptOnly
  ) {
    pushBlock(PARALLEL_TOOL_CALL_GUIDANCE);
  }

  if (promptReminders.has(ModelSystemPromptReminder.AstraAutonomy)) {
    pushBlock(ASTRA_AUTONOMY_REMINDER);
  }
  if (
    missionIdentity?.kind !== MissionV2SessionKind.Orchestrator &&
    promptReminders.has(ModelSystemPromptReminder.BoundedValidation)
  ) {
    pushBlock(BOUNDED_VALIDATION_REMINDER);
  }
  if (promptReminders.has(ModelSystemPromptReminder.SolTask)) {
    pushBlock(SOL_TASK_REMINDER);
  }

  if (promptReminders.has(ModelSystemPromptReminder.GeminiRiskLevel)) {
    // Keep the risk-field guidance consistent with the Execute schema actually
    // sent: generateToolsFromRegistry can swap in a minimal schema that omits
    // riskLevel, so nudge for it only when it is present.
    const executeTool = tools.find((tool) => tool.name === TOOL_LLM_ID_EXECUTE);
    const executeProperties = executeTool?.input_schema?.properties as
      | Record<string, unknown>
      | null
      | undefined;
    const executeHasRiskFields = Boolean(executeProperties?.riskLevel);
    pushBlock(riskLevelNudgeForGemini(executeHasRiskFields));
  }
  if (promptReminders.has(ModelSystemPromptReminder.GeminiToolPreference)) {
    const searchToolsRolledIntoExecute = !tools.some(
      (tool) =>
        tool.name === TOOL_LLM_ID_GREP ||
        tool.name === TOOL_LLM_ID_GLOB ||
        tool.name === TOOL_LLM_ID_LS
    );
    pushBlock(toolPreferenceNudgeForGemini(searchToolsRolledIntoExecute));
  }
  if (promptReminders.has(ModelSystemPromptReminder.GeminiSpecMode)) {
    pushBlock(specModeNudgeForGemini());
  }

  // Placed after the guidance it overrides so it takes precedence over it.
  if (toolExecutionMode === ToolExecutionMode.ScriptOnly) {
    pushBlock(SCRIPT_ONLY_TOOL_CALL_GUIDANCE);
  }

  // Last cached block so an active style leaves every earlier block's text
  // unchanged; only the cache breakpoint moves onto it.
  if (outputStylePrompt) {
    pushBlock(outputStylePrompt);
  }

  const lastIndex = systemMessageBlocks.length - 1;
  if (lastIndex >= 0) {
    systemMessageBlocks[lastIndex] = {
      ...systemMessageBlocks[lastIndex],
      cache_control: ONE_HOUR_CACHE_CONTROL,
    };
  }
  // After the breakpoint: the cached prefix stops before these, so sessions
  // that differ only here, such as different users or a workstream's agents,
  // all read one entry.
  if (personalInstructions) {
    pushBlock(personalInstructions);
  }
  if (sessionIdentity) {
    pushBlock(sessionIdentity);
  }
  if (evidenceGuidance) {
    pushBlock(evidenceGuidance);
  }

  return systemMessageBlocks;
}
