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
  GptImage26Sunburst = 'gpt-image-2.6-sunburst',
  GptImage26Flare = 'gpt-image-2.6-flare',
  Gemini3ProImage = 'gemini-3-pro-image-preview',
}

/** How much the image model plans before rendering (Images API `complexity`). */
export enum ImageComplexity {
  Low = 'low',
  Medium = 'medium',
  High = 'high',
}

/** Files the `generate_image` tool creates instead of a raster image. */
export enum ImageOutputType {
  Svg = 'svg',
  Gif = 'gif',
}

/** Upstream services that serve image models. */
export enum ImageModelProvider {
  OpenAI = 'openai',
  Google = 'google',
}
