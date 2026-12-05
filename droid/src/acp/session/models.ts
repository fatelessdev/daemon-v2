/**
 * The ACP projection of the session's model catalog, used by both session
 * lifecycle responses (`models` field) and the
 * `configOptions[id === "model"]` advertisement.
 */
import { logWarn } from '@factory/logging';
import { clampReasoningEffortForConfig } from '@factory/utils/models/policy';

import type { ConfigOptionsModelEntry } from '@/acp/session/types';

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
        // ACP has no way to show a level as unavailable, so a level the
        // organization disabled is left out.
        const supportedReasoningEfforts =
          model.supportedReasoningEfforts.filter(
            (effort) => !model.disabledReasoningEfforts?.includes(effort)
          );
        return {
          modelId: model.id,
          name: model.displayName,
          description:
            model.tokenMultiplier === undefined
              ? null
              : `${model.tokenMultiplier}x Factory token rate`,
          ...(model.isCustom && { supportedReasoningEfforts }),
          _meta: {
            factory: {
              supportedReasoningEfforts,
              // Rows keep the model's own default, which a rule can disable.
              defaultReasoningEffort: clampReasoningEffortForConfig(
                model,
                undefined
              ),
              ...(model.disabledReasoningEfforts?.length && {
                disabledReasoningEfforts: model.disabledReasoningEfforts,
              }),
            },
          },
        };
      });
  } catch (error) {
    logWarn('[Daemon] ACP failed to build available models, using defaults', {
      cause: error,
    });
    return [];
  }
}
