/**
 * Wire paths of the decision-model API, relative to the API base URL. Separate
 * from `LlmProxyPath` because decision models are not chat inference.
 */
export enum DecisionModelPath {
  Evaluate = '/api/llm/decision/v1/evaluate',
  /**
   * Legacy alias of {@link DecisionModelPath.Evaluate}. It accepts only the
   * registered OpenAI decision model, not retired Jev model IDs.
   */
  SystemOne = '/api/llm/decision/v1/systemone',
}

/**
 * Decision models (typed questions in, typed answers out). Deliberately a
 * separate id space from chat `ModelID`: decision models have no chat wire
 * format, so chat settings, pickers, and proxies never accept them.
 */
export enum DecisionModelId {
  Gpt6Luna = 'gpt-6-luna-decisions',
}

/** Upstream services that serve decision models. */
export enum DecisionModelProvider {
  OpenAI = 'openai',
}
