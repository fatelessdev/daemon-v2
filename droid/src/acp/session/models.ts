/**
 * Shared helpers for building the ACP model list used by both
 * session lifecycle responses (`models` field) and the
 * `configOptions[id === "model"]` advertisement.
 */
import { logWarn } from '@factory/logging';
import {
  getModelConfig,
  getTokenMultiplier,
  isAvailableInCLI,
} from '@factory/utils/llm';

import type {
  AcpSessionModelState,
  ConfigOptionsModelEntry,
} from '@/acp/session/types';
import { getDefaultModelId } from '@/models/availability';

import type { ModelInfo } from '@factory/droid-sdk-core/protocol/models';

/**
 * Fetch available models from the server, mapping to the ACP wire shape used
 * by `AcpSessionModelState.availableModels`. The same list backs the
 * `configOptions[id === "model"].options` entries.
 *
 * Resolves to an empty list when the fetch fails: every caller advertises
 * whatever it has rather than failing the session operation.
 */
export async function buildModelState(
  getModels: () => Promise<readonly ModelInfo[]>
): Promise<ConfigOptionsModelEntry[]> {
  try {
    const available = await getModels();

    return available
      .filter((model) => !model.disabled)
      .map((model) => {
        const tuiConfig =
          !model.isCustom && isAvailableInCLI(model.id)
            ? getModelConfig(model.id)
            : null;
        const multiplier = tuiConfig?.modelId
          ? getTokenMultiplier(tuiConfig.modelId)
          : undefined;
        const description =
          multiplier !== undefined ? `${multiplier}x Factory token rate` : null;

        return {
          modelId: model.id,
          name: model.displayName,
          description,
        };
      });
  } catch (error) {
    logWarn('[Daemon] ACP failed to build available models, using defaults', {
      cause: error,
    });
    return [];
  }
}

/**
 * Combine pre-fetched available models with the session's current model ID,
 * falling back to the first available model if the current one is not in the
 * list.
 */
export function applyCurrentModel(
  availableModels: ConfigOptionsModelEntry[],
  currentModelId: string
): AcpSessionModelState {
  const fallbackModel =
    currentModelId && availableModels.some((m) => m.modelId === currentModelId)
      ? currentModelId
      : (availableModels[0]?.modelId ??
        (currentModelId || getDefaultModelId()));

  return { availableModels, currentModelId: fallbackModel };
}
