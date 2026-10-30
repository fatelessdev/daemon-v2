/**
 * Embedding-only identifiers. They do not participate in the chat ModelID
 * registry, model picker, or chat inference/billing.
 */
export enum EmbeddingModelId {
  TextEmbedding3Large = 'text-embedding-3-large',
}

/** Providers whose embedding endpoints can serve registered models. */
export enum EmbeddingModelProvider {
  OpenAI = 'openai',
}
