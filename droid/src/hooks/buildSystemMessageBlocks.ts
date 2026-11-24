import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  MissionMachineTargetKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import { ONE_HOUR_CACHE_CONTROL } from '@factory/droid-core/llms/client/constants';
import {
  TextBlock,
  CacheLabel,
  MessageContentBlockType,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { getCachedPrincipalKind } from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  findClosestModelId,
  getLLMConfig,
  ModelSystemPromptReminder,
} from '@factory/utils/llm';
import {
  getMissionV2SessionTagMetadata,
  isMissionV2LedgerOn,
} from '@factory/utils/session';

import {
  COMMUNICATION_GUIDANCE,
  COMMUNICATION_GUIDANCE_V2,
  PARALLEL_TOOL_CALL_GUIDANCE,
  SCRIPT_ONLY_TOOL_CALL_GUIDANCE,
  SERVICE_ACCOUNT_CONNECTOR_GUIDANCE,
  TODO_BATCHING_GUIDANCE,
  TODO_TOOL_GUIDANCE,
} from '@/hooks/constants';
import {
  riskLevelNudgeForGemini,
  specModeNudgeForGemini,
  toolPreferenceNudgeForGemini,
} from '@/hooks/geminiSystemPrompt';
import { noUnnecessaryCommentsSpec } from '@/hooks/opus47SystemPrompt';
import { getSystemPrompt } from '@/hooks/systemPrompt';
import { BuildSystemMessageParams } from '@/hooks/types';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
  getActiveMigrationRecord,
  getMigrationInstructions,
} from '@/services/migration/store';
import { getMissionV2RoleGuidance } from '@/services/mission/prompts';
import { getCachedMissionTemplateRepositories } from '@/services/mission-v2/machines';
import {
  getHackbotIdentityBlock,
  getHackbotRoleGuidance,
  omitsWorkstreamExtras,
} from '@/services/mission-v2/profile';
import { getSessionService } from '@/services/SessionService';
import { MISSION_SHARED_FOLDER_GUIDANCE } from '@/services/space-sync/constants';
import { getBuiltinSkillDefinitions } from '@/skills/builtin/builtinSkillDefinitions';

import type { SystemPromptConfig } from '@factory/droid-sdk-core/protocol/session';

const ASTRA_AUTONOMY_REMINDER =
  'Work autonomously: make reasonable in-scope assumptions and continue unless a consequential ambiguity blocks you.';

const ANTHROPIC_PROSE_GUIDANCE =
  'In user-facing prose, avoid mannered phrasing and compressed shorthand. Use plain language and clear, complete sentences; stay concise without sacrificing clarity or necessary technical detail.';

/**
 * Resolves the behavioral prompt in precedence order: replacement or runtime
 * base, preset append, then the legacy CLI append.
 */
export function resolveSystemPromptOverride({
  systemPrompt,
  systemPromptOverride,
  appendSystemPrompt,
}: {
  systemPrompt?: SystemPromptConfig;
  systemPromptOverride?: string;
  appendSystemPrompt?: string | null;
}): string | undefined {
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
  tools,
  systemPromptOverride,
  outputStylePrompt,
}: BuildSystemMessageParams): (TextBlock & CacheLabel)[] {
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
  const baseSystemPrompt = systemPromptOverride ?? getSystemPrompt();
  const systemPrompt = getFlag(FactoryFeatureFlags.CommunicationPromptV2)
    ? baseSystemPrompt.replace(
        COMMUNICATION_GUIDANCE,
        COMMUNICATION_GUIDANCE_V2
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

  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();
  if (sessionId && getActiveMigrationRecord(sessionId)) {
    pushBlock(getMigrationInstructions(sessionId));
  }
  const sessionTags = sessionService.getCurrentSessionTags();
  const missionIdentity = getMissionV2SessionTagMetadata(sessionTags);
  if (missionIdentity) {
    // An agent's own session title describes its assignment, not the mission.
    // Remote orchestrator titles may be unavailable in the local session store.
    const missionTitle = sessionService.getSessionTitle(
      missionIdentity.kind === MissionV2SessionKind.Agent
        ? missionIdentity.missionId
        : undefined
    );
    // Rebuilt on every request, so the repositories come from a cache that
    // changes only when a template's build does; the prompt stays stable.
    const templateRepositories =
      missionIdentity.kind === MissionV2SessionKind.Orchestrator
        ? getCachedMissionTemplateRepositories(
            (missionIdentity.machines ?? []).flatMap((machine) =>
              machine.target.kind === MissionMachineTargetKind.Template
                ? [machine.target.templateId]
                : []
            )
          )
        : undefined;
    const roleGuidanceOptions = {
      missionTitle: missionTitle ?? undefined,
      sessionId: sessionId ?? undefined,
      templateRepositories,
    };
    pushBlock(
      getHackbotRoleGuidance(missionIdentity, roleGuidanceOptions) ??
        getMissionV2RoleGuidance(missionIdentity, {
          ...roleGuidanceOptions,
          sharedSessionDelivery: getFlag(
            FactoryFeatureFlags.AutomationSharedSessionDelivery
          ),
          listeners: getFlag(FactoryFeatureFlags.Listeners),
        })
    );
    const omitExtras = omitsWorkstreamExtras();
    if (isMissionV2LedgerOn(missionIdentity) && !omitExtras) {
      pushBlock(getBuiltinSkillDefinitions().missionLedger.systemPrompt);
    }
    // Daemon (Hackbot ADR-0003): a detached agent has no shared folder.
    if (
      !omitExtras &&
      !(
        missionIdentity.kind === MissionV2SessionKind.Agent &&
        missionIdentity.detachedSpace
      )
    ) {
      pushBlock(MISSION_SHARED_FOLDER_GUIDANCE);
    }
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

  // Last content block so an active style leaves every earlier block's
  // text unchanged; only the trailing cache breakpoint moves onto it.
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

  return systemMessageBlocks;
}
