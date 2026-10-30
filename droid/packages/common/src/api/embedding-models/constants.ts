import { EmbeddingModelId } from './enums';

/** Explicit session-index choice; registration alone never authorizes egress. */
export const SESSION_INDEX_EMBEDDING_MODEL_ID =
  EmbeddingModelId.TextEmbedding3Large;

/**
 * What a session-search vector is: the session-index model at one width,
 * unit-normalized. The device's recipe string and the cloud's are both
 * rendered from this, so they cannot disagree about the model or the width.
 */
export const SESSION_INDEX_EMBEDDING_RECIPE = {
  model: SESSION_INDEX_EMBEDDING_MODEL_ID,
  dimensions: 1024,
} as const;
