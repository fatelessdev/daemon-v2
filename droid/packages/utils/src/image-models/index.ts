import { ImageModelId } from '@factory/common/api/image-models';

import {
  DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
  GENERATE_IMAGE_REFERENCE_CONSTRAINTS_BY_MODEL,
  IMAGE_GENERATION_MODEL_PREFERENCE,
  IMAGE_MODEL_REGISTRY,
  IMAGE_MODEL_TRANSPORT_PROVIDERS,
} from './constants';

import type {
  GenerateImageReferenceConstraints,
  ImageModelConfig,
} from './types';
import type { ImageControls } from '@factory/common/api/image-models';
import type { InferenceRegion } from '@factory/common/shared';
import type { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

export type {
  GenerateImageReferenceConstraints,
  ImageModelConfig,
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
 * Whether the model accepts every control set in `controls`. A model that
 * does not would reject the request or silently ignore the control, so the
 * `generate_image` chain drops it for that call.
 */
export function supportsImageControls(
  modelId: ImageModelId,
  controls: ImageControls
): boolean {
  const accepted = getImageModel(modelId).controls ?? [];
  return Object.entries(controls).every(
    ([control, value]) =>
      value === undefined || accepted.some((name) => name === control)
  );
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
 * Effective reference-image constraints for one `generate_image` call. The
 * same loaded images serve every model in the content-policy fallback chain,
 * so the result is the strictest combination across `modelIds` (media-type
 * intersection, smallest byte cap): a mid-call model switch can never hold
 * images the next model rejects. An empty or unknown chain gets the baseline.
 */
export function resolveGenerateImageReferenceConstraints(
  modelIds: readonly ImageModelId[],
  constraintsByModel: Partial<
    Record<ImageModelId, GenerateImageReferenceConstraints>
  > = GENERATE_IMAGE_REFERENCE_CONSTRAINTS_BY_MODEL
): GenerateImageReferenceConstraints {
  const constraints = modelIds.map(
    (modelId) =>
      constraintsByModel[modelId] ??
      DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS
  );
  const [first, ...rest] = constraints;
  if (!first) {
    return DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS;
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
