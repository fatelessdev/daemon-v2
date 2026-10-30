import {
  ContextCategoryColorKey,
  type GetContextBreakdownResult,
} from '@factory/droid-sdk-core/protocol/droid';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { approxTokensFromChars } from '@factory/utils/llm';

import { extractSystemReminderBlocks } from '@/commands/contextUtils';
import { attachExistingSummary } from '@/hooks/compaction/CompactionManager';
import { loadLastSummaryMetas } from '@/hooks/compaction/summaryMeta';
import { getTuiModelConfig } from '@/models/config';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getAllSkills } from '@/skills/builtin';
import {
  measureDroidDescriptionChars,
  measureMcpToolsChars,
  measureMessagesChars,
  measureSkillEntryChars,
  measureSystemPromptChars,
  measureToolsChars,
} from '@/utils/contextMeasurement';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';

import type { CustomDroid, Skill } from '@factory/common/settings';

/**
 * Builds the canonical latest-call compaction count plus the estimated
 * composition breakdown rendered by `/context`. Returns structured data for
 * serialization over the daemon protocol.
 *
 * Operates against the active session controlled by SessionService; the daemon
 * routes per-session calls by selecting the matching DroidClient before this
 * function is invoked, so no sessionId argument is needed here.
 */
export async function buildContextBreakdown(): Promise<GetContextBreakdownResult> {
  const sessionService = getSessionService();
  const modelSetting = sessionService.getModel();
  const modelConfig = getTuiModelConfig(modelSetting);
  const modelId = modelConfig.id ?? modelSetting;
  const modelProvider = modelConfig.modelProvider;
  const modelDisplayName = modelConfig.displayName ?? modelSetting;

  // A custom model's config id is its upstream name, which neither finds the
  // model's declared window nor stays out of the built-in registry. The
  // session's own id is the key every other context meter uses.
  const contextBudget = getSettingsService().getCompactionTokenLimitForModel(
    modelConfig.isCustom ? modelSetting : modelId
  );
  const lastCallCompactionTokens = computeLastCallCompactionTokens(
    sessionService.getLastCallTokenUsage()
  );

  const systemPromptChars = measureSystemPromptChars(modelId, modelProvider);
  const systemPromptTokens = approxTokensFromChars(systemPromptChars);

  const toolsChars = await measureToolsChars();

  const { totalChars: mcpToolsChars, servers: mcpServers } =
    await measureMcpToolsChars();
  const mcpToolsTokens = approxTokensFromChars(mcpToolsChars);

  let rawMessages: { role: string; content: unknown[] }[] = [];
  try {
    const { latest: lastSummary } = await loadLastSummaryMetas(
      sessionService
    ).catch(() => {
      logWarn('[contextBreakdown] Failed to load latest compaction summary');
      return { latest: undefined };
    });
    rawMessages = attachExistingSummary({
      messages: getConversationStateManager().getConversationHistory(),
      lastSummary,
    });
  } catch {
    // empty
  }

  const { userInfoChars, agentsMdChars, skillsChars } =
    extractSystemReminderBlocks(rawMessages);
  const userInfoTokens = approxTokensFromChars(userInfoChars);
  const agentsMdTokens = approxTokensFromChars(agentsMdChars);
  const skillsTokens = approxTokensFromChars(skillsChars);

  const messagesChars = measureMessagesChars(rawMessages);
  const messagesTokens = approxTokensFromChars(messagesChars);

  let droids: CustomDroid[] = [];
  try {
    droids = await getDroidLoaderSingleton().loadAllDroids();
  } catch {
    // ignore
  }
  const droidsChars = droids.reduce(
    (sum, d) => sum + measureDroidDescriptionChars(d),
    0
  );
  const droidsTokens = approxTokensFromChars(droidsChars);

  let skills: Skill[] = [];
  try {
    skills = await getAllSkills({ validOnly: true });
    skills = skills.filter((s) => s.location !== SkillLocation.Builtin);
  } catch {
    // ignore
  }

  // Invariant: measureToolsChars() is expected to include the chars contributed
  // by droid descriptions, so subtracting them yields the chars attributable to
  // first-party tools alone. MCP context is measured separately because deferred
  // tool reminders are not provider tool schemas.
  if (toolsChars < droidsChars) {
    logWarn(
      '[contextBreakdown] tools char measurement is smaller than droid components'
    );
  }
  const adjustedToolsChars = Math.max(0, toolsChars - droidsChars);
  const adjustedToolsTokens = approxTokensFromChars(adjustedToolsChars);

  const usedTokens =
    systemPromptTokens +
    adjustedToolsTokens +
    mcpToolsTokens +
    userInfoTokens +
    agentsMdTokens +
    droidsTokens +
    skillsTokens +
    messagesTokens;
  const freeTokens = Math.max(0, contextBudget - usedTokens);

  const categories = [
    {
      name: 'System prompt',
      tokens: systemPromptTokens,
      colorKey: ContextCategoryColorKey.SystemPrompt,
    },
    {
      name: 'System tools',
      tokens: adjustedToolsTokens,
      colorKey: ContextCategoryColorKey.SystemTools,
    },
    {
      name: 'MCP tools',
      tokens: mcpToolsTokens,
      colorKey: ContextCategoryColorKey.McpTools,
    },
    {
      name: 'User info',
      tokens: userInfoTokens,
      colorKey: ContextCategoryColorKey.UserInfo,
    },
    {
      name: 'AGENTS.md',
      tokens: agentsMdTokens,
      colorKey: ContextCategoryColorKey.AgentsMd,
    },
    {
      name: 'Custom agents',
      tokens: droidsTokens,
      colorKey: ContextCategoryColorKey.CustomAgents,
    },
    {
      name: 'Skills',
      tokens: skillsTokens,
      colorKey: ContextCategoryColorKey.Skills,
    },
    {
      name: 'Messages',
      tokens: messagesTokens,
      colorKey: ContextCategoryColorKey.Messages,
    },
  ];

  const skillEntries = skills.map((skill) => ({
    name: skill.metadata.name,
    location: skill.location,
    tokens: approxTokensFromChars(measureSkillEntryChars(skill)),
  }));

  const mcpServerEntries = mcpServers.map((server) => ({
    name: server.name,
    toolCount: server.toolCount,
    tokens: approxTokensFromChars(server.chars),
  }));

  const droidEntries = droids.map((droid) => ({
    name: droid.metadata.name,
    location: droid.location,
    tokens: approxTokensFromChars(measureDroidDescriptionChars(droid)),
  }));

  return {
    modelId,
    modelDisplayName,
    contextBudget,
    ...(lastCallCompactionTokens > 0 ? { lastCallCompactionTokens } : {}),
    usedTokens,
    freeTokens,
    categories,
    skills: skillEntries,
    mcpServers: mcpServerEntries,
    droids: droidEntries,
  };
}
