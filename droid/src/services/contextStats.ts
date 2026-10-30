import {
  ContextStatsAccuracy,
  type ContextStats,
} from '@factory/droid-sdk-core/protocol/droid';
import { type ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { getCachedInferenceRegion } from '@factory/runtime/auth';
import {
  approxTokensFromChars,
  getLLMModel,
  resolveModelId,
} from '@factory/utils/llm';

import { extractSystemReminderBlocks } from '@/commands/contextUtils';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  measureDroidDescriptionChars,
  measureMcpToolsChars,
  measureMessagesChars,
  measureSystemPromptChars,
  measureToolsChars,
} from '@/utils/contextMeasurement';
import type { RawMessage } from '@/utils/types';

function getActiveModelSelection(): {
  modelId: string;
  reasoningEffort: ReasoningEffort;
} {
  const sessionService = getSessionService();

  if (sessionService.isSpecMode() && sessionService.hasSpecModeModel()) {
    return {
      modelId: sessionService.getSpecModeModel(),
      reasoningEffort: sessionService.getSpecModeReasoningEffort(),
    };
  }

  return {
    modelId: sessionService.getModel(),
    reasoningEffort: sessionService.getReasoningEffort(),
  };
}

function getContextLimit(params: {
  modelId: string;
  reasoningEffort: ReasoningEffort;
}): { limit: number; modelProvider: string; measuredModelId: string } {
  const resolvedModelId = resolveModelId(params.modelId);

  if (resolvedModelId) {
    const inferenceRegion = getCachedInferenceRegion();
    const model = getLLMModel({
      modelId: resolvedModelId,
      reasoningEffort: params.reasoningEffort,
      inferenceRegion,
    });
    return {
      limit: model.maxInputTokens,
      modelProvider: model.modelProvider,
      measuredModelId: resolvedModelId,
    };
  }

  return {
    limit: getSettingsService().getCompactionTokenLimitForModel(params.modelId),
    modelProvider: 'anthropic',
    measuredModelId: params.modelId,
  };
}

export async function getContextStats(): Promise<ContextStats> {
  const sessionService = getSessionService();
  const { modelId, reasoningEffort } = getActiveModelSelection();
  const { limit, modelProvider, measuredModelId } = getContextLimit({
    modelId,
    reasoningEffort,
  });

  const [toolsChars, mcpToolsResult, messageEvents, droids] = await Promise.all(
    [
      measureToolsChars(),
      measureMcpToolsChars(),
      sessionService.getAllMessageEvents(),
      getDroidLoaderSingleton()
        .loadAllDroids()
        .catch(() => []),
    ]
  );

  const rawMessages: RawMessage[] = messageEvents
    .filter((event) => event.message)
    .map((event) => {
      const message = event.message;
      const content =
        typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : (message.content as unknown[]);

      return {
        role: message.role,
        content,
      };
    });

  const { userInfoChars, agentsMdChars, skillsChars } =
    extractSystemReminderBlocks(rawMessages);
  const messagesChars = measureMessagesChars(rawMessages);
  const droidsChars = droids.reduce(
    (sum, droid) => sum + measureDroidDescriptionChars(droid),
    0
  );

  const systemPromptTokens = approxTokensFromChars(
    measureSystemPromptChars(measuredModelId, modelProvider)
  );
  const mcpToolsTokens = approxTokensFromChars(mcpToolsResult.totalChars);
  const droidsTokens = approxTokensFromChars(droidsChars);
  const skillsTokens = approxTokensFromChars(skillsChars);
  const toolsTokens = Math.max(
    0,
    approxTokensFromChars(toolsChars) - droidsTokens
  );
  const used =
    systemPromptTokens +
    toolsTokens +
    mcpToolsTokens +
    approxTokensFromChars(userInfoChars) +
    approxTokensFromChars(agentsMdChars) +
    droidsTokens +
    skillsTokens +
    approxTokensFromChars(messagesChars);

  return {
    used,
    remaining: Math.max(0, limit - used),
    limit,
    accuracy: ContextStatsAccuracy.Estimated,
    updatedAt: new Date().toISOString(),
  };
}
