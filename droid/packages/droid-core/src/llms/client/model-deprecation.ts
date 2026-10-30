import { getFlag, getFlagValues } from '@factory/runtime/feature-flags';
import { getModel, getModelFeatureFlags } from '@factory/utils/llm';
import {
  filterModelsByFlags,
  resolveHardDeprecatedModelFallbackCore,
} from '@factory/utils/models';

import type { ModelFallback } from './types';

type Translate = (key: string, options?: Record<string, string>) => string;

function getDefaultCandidateModelIds(): readonly string[] {
  return filterModelsByFlags(getFlagValues(getModelFeatureFlags()));
}

export function resolveHardDeprecatedModelFallback(
  modelId: string,
  options: {
    translate: Translate;
    candidateModelIds?: readonly string[] | ReadonlySet<string>;
    getCandidateModelIds?: () => readonly string[] | ReadonlySet<string>;
    isCandidateAllowed?: (candidateModelId: string) => boolean;
  }
): ModelFallback | null {
  let candidateModelIds: ReadonlySet<string> | undefined;
  const getCandidateModelIds = () => {
    if (!candidateModelIds) {
      const modelIds =
        options.candidateModelIds ??
        options.getCandidateModelIds?.() ??
        getDefaultCandidateModelIds();
      candidateModelIds =
        modelIds instanceof Set ? modelIds : new Set(modelIds);
    }
    return candidateModelIds;
  };

  const resolution = resolveHardDeprecatedModelFallbackCore(modelId, {
    getFlag,
    isCandidateAvailable: (candidateModelId) =>
      getCandidateModelIds().has(candidateModelId),
    ...(options.isCandidateAllowed
      ? { isCandidateAllowed: options.isCandidateAllowed }
      : {}),
  });
  if (!resolution) {
    return null;
  }

  const { deprecatedModelId, fallbackModelId } = resolution;
  const model = getModel(deprecatedModelId).name;
  if (!fallbackModelId) {
    return {
      previousModelId: deprecatedModelId,
      message: options.translate(
        'common:appMessages.modelHardDeprecatedNoFallback',
        { model }
      ),
    };
  }

  const fallbackModel = getModel(fallbackModelId).name;
  return {
    previousModelId: deprecatedModelId,
    fallbackModelId,
    message: options.translate(
      'common:appMessages.modelHardDeprecatedFallback',
      { model, fallbackModel }
    ),
  };
}
