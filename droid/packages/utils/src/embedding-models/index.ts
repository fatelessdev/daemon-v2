import { EmbeddingModelId } from '@factory/common/api/embedding-models';

import { EMBEDDING_MODEL_REGISTRY } from './constants';

import type { EmbeddingModelConfig } from './types';

export { embeddingRequestSchema, embeddingResponseSchema } from './schemas';
export type { EmbeddingModelConfig } from './types';

const EMBEDDING_MODEL_IDS: ReadonlySet<string> = new Set(
  Object.values(EmbeddingModelId)
);

/** Narrow an untrusted model name before looking up its embedding capabilities. */
export function isEmbeddingModelId(
  modelId: string
): modelId is EmbeddingModelId {
  return EMBEDDING_MODEL_IDS.has(modelId);
}

/** Resolve provider metadata for a validated embedding-only model ID. */
export function getEmbeddingModel(
  modelId: EmbeddingModelId
): EmbeddingModelConfig {
  return EMBEDDING_MODEL_REGISTRY[modelId];
}
