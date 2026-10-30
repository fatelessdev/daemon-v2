/**
 * Wire paths of the decision-model API, relative to the API base URL. Separate
 * from `LlmProxyPath` because decision models are not chat inference.
 */
export enum DecisionModelPath {
  Evaluate = '/api/llm/decision/v1/evaluate',
  /**
   * TypeSafe-SDK alias of {@link DecisionModelPath.Evaluate}: the SDK appends
   * `/v1/systemone` to its base URL, so `baseURL=<api>/api/llm/decision` works.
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
  JevLatest = 'jev-latest',
  JevPreview = 'jev-preview',
}

/** Upstream services that serve decision models. */
export enum DecisionModelProvider {
  OpenAI = 'openai',
  TypeSafe = 'typesafe',
}
