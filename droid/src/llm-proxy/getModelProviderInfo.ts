import {
  ApiProvider,
  LLMModelTier,
  ModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import { getShieldModel, isShieldModelId } from '@factory/utils/droid-shield';
import {
  getImageModel,
  getImageModelTransportProvider,
  isImageModelId,
} from '@factory/utils/image-models';
import { getLLMConfig } from '@factory/utils/llm';

import type { ModelProviderInfo } from '@/llm-proxy/types';
import { getTuiModelConfig } from '@/models/config';

/**
 * Gets model provider info for a given model, with fallback construction for custom models.
 */
export function getModelProviderInfo(selectedModel: string): ModelProviderInfo {
  if (isShieldModelId(selectedModel)) {
    const config = getShieldModel(selectedModel);
    return {
      id: selectedModel,
      name: config.name,
      shortName: config.shortName,
      modelProvider: config.provider,
      apiProviders: config.apiProviders,
      tier: config.tier,
      supportedReasoningEfforts: [config.reasoningEffort],
    };
  }

  if (isImageModelId(selectedModel)) {
    const config = getImageModel(selectedModel);
    return {
      id: selectedModel,
      name: config.name,
      shortName: config.shortName,
      modelProvider: getImageModelTransportProvider(selectedModel),
      apiProviders: [...config.apiProviders],
      tier: config.tier,
      supportedReasoningEfforts:
        getTuiModelConfig(selectedModel).supportedReasoningEfforts,
    };
  }

  const tuiModelConfig = getTuiModelConfig(selectedModel);
  const modelId = tuiModelConfig.modelId || (selectedModel as ModelID);

  try {
    const modelConfig = getLLMConfig({ modelId });
    return {
      id: modelConfig.id,
      name: modelConfig.name,
      shortName: modelConfig.shortName,
      modelProvider: modelConfig.provider,
      apiProviders: modelConfig.apiProviders,
      tier: modelConfig.tier,
      supportedReasoningEfforts: modelConfig.reasoningEffort.supported,
    };
  } catch {
    // Custom model fallback
    return {
      id: modelId,
      name: selectedModel,
      shortName: selectedModel,
      modelProvider: tuiModelConfig.modelProvider,
      apiProviders: [ApiProvider.ANTHROPIC], // Safe fallback for custom models
      tier: LLMModelTier.Standard,
      supportedReasoningEfforts: tuiModelConfig.supportedReasoningEfforts,
    };
  }
}
