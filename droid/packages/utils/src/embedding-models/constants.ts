import {
  EmbeddingModelId,
  EmbeddingModelProvider,
  SESSION_INDEX_EMBEDDING_RECIPE,
} from '@factory/common/api/embedding-models';

import type { EmbeddingModelConfig } from './types';

/** The sole source of embedding provider capabilities and selected vector shapes. */
export const EMBEDDING_MODEL_REGISTRY: Record<
  EmbeddingModelId,
  EmbeddingModelConfig
> = {
  [EmbeddingModelId.TextEmbedding3Large]: {
    id: EmbeddingModelId.TextEmbedding3Large,
    provider: EmbeddingModelProvider.OpenAI,
    endpoint: 'https://api.openai.com/v1/embeddings',
    // The session index is this model's only consumer and fixes its width.
    dimensions: SESSION_INDEX_EMBEDDING_RECIPE.dimensions,
    maxInputCharacters: 8191,
    maxInputTokens: 8192,
    maxBatchSize: 16,
    maxRequestBytes: 32768,
    maxProviderInputs: 2048,
    maxProviderRequestTokens: 300_000,
    inputUsdPerMillionTokens: 0.13,
  },
};
