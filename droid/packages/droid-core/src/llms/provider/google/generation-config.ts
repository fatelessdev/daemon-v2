import { isImageModelId } from '@factory/utils/image-models';
import { GeminiRequestConfig } from '@factory/utils/llm/types';

/**
 * Adapt the registry-derived Gemini `generationConfig` for image-generation
 * models. Those models must opt into the IMAGE output modality (otherwise
 * Gemini returns only text) and do not support thinking: leaving
 * `thinkingConfig`/`thinking_level` on the request makes Vertex reject it
 * with INVALID_ARGUMENT ("thinking_level is not supported by this model").
 * Non-image models get the config back unchanged (same object identity), so
 * existing requests are byte-identical.
 */
export function buildImageAwareGenerationConfig(
  model: string,
  generationConfig: GeminiRequestConfig['generationConfig']
):
  | GeminiRequestConfig['generationConfig']
  | (Omit<GeminiRequestConfig['generationConfig'], 'thinkingConfig'> & {
      responseModalities: string[];
    }) {
  if (!isImageModelId(model)) {
    return generationConfig;
  }
  const { thinkingConfig: _thinkingConfig, ...withoutThinking } =
    generationConfig;
  return {
    ...withoutThinking,
    responseModalities: ['TEXT', 'IMAGE'],
  };
}
