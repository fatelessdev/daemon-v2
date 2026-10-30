import { ImageModelId } from '@factory/common/api/image-models';

import {
  DEFAULT_GENERATE_IMAGE_INPUT_IMAGE_CONSTRAINTS,
  GENERATE_IMAGE_INPUT_IMAGE_CONSTRAINTS_BY_MODEL,
  IMAGE_GENERATION_MODEL_PREFERENCE,
  IMAGE_MODEL_REGISTRY,
  IMAGE_MODEL_TRANSPORT_PROVIDERS,
} from './constants';

import type {
  GenerateImageInputImageConstraints,
  ImageModelConfig,
  ResolveImageGenerationModelIdsOptions,
} from './types';
import type { InferenceRegion } from '@factory/common/shared';
import type { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

export type {
  GenerateImageInputImageConstraints,
  ImageModelConfig,
  ResolveImageGenerationModelIdsOptions,
} from './types';

const IMAGE_MODEL_IDS: ReadonlySet<string> = new Set(
  Object.values(ImageModelId)
);

/**
 * Whether `modelId` names a `generate_image` model. Image ids are absent from
 * the chat registry, so check this before a chat lookup on any id that may
 * name either kind (proxy admission, policy, tool routing).
 */
export function isImageModelId(modelId: string): modelId is ImageModelId {
  return IMAGE_MODEL_IDS.has(modelId);
}

/**
 * Image-specific metadata (display names, provider, input-image limits) for a
 * known image model. Use this rather than the chat registry for anything shown
 * in image pickers or used by the `generate_image` tool; narrow untrusted ids
 * with {@link isImageModelId} first.
 */
export function getImageModel(modelId: ImageModelId): ImageModelConfig {
  return IMAGE_MODEL_REGISTRY[modelId];
}

/**
 * The chat `ModelProvider` whose transport family serves the image model, for
 * surfaces keyed by chat providers (TUI model config, provider grouping and
 * icons).
 */
export function getImageModelTransportProvider(
  modelId: ImageModelId
): ModelProvider {
  return IMAGE_MODEL_TRANSPORT_PROVIDERS[getImageModel(modelId).provider];
}

/** Whether orgs inferring in `inferenceRegion` may use the model. */
export function isImageModelAvailableInRegion(
  modelId: ImageModelId,
  inferenceRegion: InferenceRegion
): boolean {
  return getImageModel(modelId).regions.includes(inferenceRegion);
}

/**
 * Find the image model a BYOK model string names, mirroring the chat
 * `findClosestModelId`: an exact id, then the longest id the string contains,
 * then registry `matchPatterns`. A pattern overrides a substring match only
 * when the substring model's own patterns do not confirm it.
 */
export function findClosestImageModelId(
  modelString: string
): ImageModelId | undefined {
  if (isImageModelId(modelString)) return modelString;

  const normalized = modelString.toLowerCase();
  const substringMatch = Object.values(ImageModelId)
    .sort((a, b) => b.length - a.length)
    .find((modelId) => normalized.includes(modelId));

  const matchesPatterns = (modelId: ImageModelId): boolean =>
    getImageModel(modelId).matchPatterns.some((pattern) =>
      pattern.test(normalized)
    );
  if (substringMatch && matchesPatterns(substringMatch)) {
    return substringMatch;
  }
  const [patternMatch] = Object.values(ImageModelId)
    .filter(matchesPatterns)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  return patternMatch ?? substringMatch;
}

/**
 * Every image model a user or org may pick for `generate_image`, in tool
 * preference order. Powers the model pickers and the org allowlist.
 */
export function getSelectableImageGenerationModelIds(): ImageModelId[] {
  return [...IMAGE_GENERATION_MODEL_PREFERENCE];
}

/**
 * Whether the org's `imageGenerationAllowedModelIds` managed setting admits
 * `modelId`: `undefined` allows every model, an empty list allows none.
 */
export function isImageGenerationModelAllowed(
  modelId: string,
  allowedModelIds: readonly string[] | undefined
): boolean {
  return allowedModelIds === undefined || allowedModelIds.includes(modelId);
}

/**
 * The image models a user may pick given the org allowlist:
 * {@link getSelectableImageGenerationModelIds} restricted by
 * {@link isImageGenerationModelAllowed}. Powers the `imageGenerationModel` pickers on
 * every surface.
 */
export function getAvailableImageGenerationModelIds(
  allowedModelIds: readonly string[] | undefined
): ImageModelId[] {
  return getSelectableImageGenerationModelIds().filter((modelId) =>
    isImageGenerationModelAllowed(modelId, allowedModelIds)
  );
}

/**
 * Resolve the image models the `generate_image` tool drives, in order: the
 * tool uses the first entry and falls back to later entries when a provider
 * refuses a prompt on content-policy grounds or fails.
 *
 * The chain is `availableModelIds` with the preferred model, when it is one
 * of them, moved to the front; a preferred model outside that set (unknown,
 * retired, or disallowed) is ignored. Org-level availability as a whole is
 * governed by the `imageGenerationEnabled` managed setting (which gates tool
 * registration and the LLM proxy), not by per-model feature flags.
 */
export function resolveImageGenerationModelIds({
  preferredModelId,
  availableModelIds,
}: ResolveImageGenerationModelIdsOptions): ImageModelId[] {
  const preferred = availableModelIds.find(
    (modelId) => modelId === preferredModelId
  );
  return preferred === undefined
    ? [...availableModelIds]
    : [
        preferred,
        ...availableModelIds.filter((modelId) => modelId !== preferred),
      ];
}

/**
 * Effective reference-image constraints for one `generate_image` call. The
 * same loaded images serve every model in the content-policy fallback chain,
 * so the result is the strictest combination across `modelIds` (media-type
 * intersection, smallest byte cap): a mid-call model switch can never hold
 * images the next model rejects. An empty or unknown chain gets the baseline.
 */
export function resolveGenerateImageInputImageConstraints(
  modelIds: readonly ImageModelId[],
  constraintsByModel: Partial<
    Record<ImageModelId, GenerateImageInputImageConstraints>
  > = GENERATE_IMAGE_INPUT_IMAGE_CONSTRAINTS_BY_MODEL
): GenerateImageInputImageConstraints {
  const constraints = modelIds.map(
    (modelId) =>
      constraintsByModel[modelId] ??
      DEFAULT_GENERATE_IMAGE_INPUT_IMAGE_CONSTRAINTS
  );
  const [first, ...rest] = constraints;
  if (!first) {
    return DEFAULT_GENERATE_IMAGE_INPUT_IMAGE_CONSTRAINTS;
  }
  return rest.reduce(
    (effective, next) => ({
      mediaTypes: effective.mediaTypes.filter((mediaType) =>
        next.mediaTypes.includes(mediaType)
      ),
      maxImageBytes: Math.min(effective.maxImageBytes, next.maxImageBytes),
    }),
    first
  );
}
