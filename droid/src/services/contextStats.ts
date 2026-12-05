import {
  ContextStatsAccuracy,
  type ContextStats,
} from '@factory/droid-sdk-core/protocol/droid';
import { type ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { getCachedInferenceRegion } from '@factory/runtime/auth';
import { getLLMModel, resolveModelId } from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';

import { measureContextMap } from '@/services/contextBreakdown';
import { mapTokens } from '@/services/contextMap';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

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
}): number {
  const resolvedModelId = resolveModelId(params.modelId);

  if (resolvedModelId) {
    return getLLMModel({
      modelId: resolvedModelId,
      reasoningEffort: params.reasoningEffort,
      inferenceRegion: getCachedInferenceRegion(),
    }).maxInputTokens;
  }

  const settingsService = getSettingsService();
  return findCustomModel(params.modelId, settingsService.getCustomModels())
    ? settingsService.getModelInputWindow(params).maxInputTokens
    : settingsService.getCompactionTokenLimitForModel(params.modelId);
}

export async function getContextStats(
  systemPromptOverride: string | undefined
): Promise<ContextStats> {
  const limit = getContextLimit(getActiveModelSelection());
  const { map } = await measureContextMap(systemPromptOverride);
  const used = mapTokens(map.blocks);

  return {
    used,
    remaining: Math.max(0, limit - used),
    limit,
    accuracy: ContextStatsAccuracy.Estimated,
    updatedAt: new Date().toISOString(),
  };
}
