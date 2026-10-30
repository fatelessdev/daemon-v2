/**
 * Image-generation models driven by the `generate_image` tool. A separate id
 * space from chat `ModelID`, so chat model pickers never list them. The values
 * are the ids clients send to the LLM proxy and persist in settings, so they
 * must never change.
 */
export enum ImageModelId {
  GptImage2 = 'gpt-image-2',
  GptImage25Sunburst = 'gpt-image-2.5-sunburst',
  GptImage25Flare = 'gpt-image-2.5-flare',
  Gemini3ProImage = 'gemini-3-pro-image-preview',
}

/** Upstream services that serve image models. */
export enum ImageModelProvider {
  OpenAI = 'openai',
  Google = 'google',
}
