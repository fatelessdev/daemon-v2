/**
 * Provider identification for the GenAI surface: the one derived value in a
 * module whose other literals are fixed (`genai/enums.ts`,
 * `genai/constants.ts`).
 */

import { GenAiProviderName } from '@/telemetry/genai/enums';

/**
 * Model-id prefixes that identify a provider, most specific first.
 *
 * A prefix table rather than the model registry in `@factory/utils/llm`: that
 * registry's `provider` field is Factory's routing and billing concept, not the
 * model's vendor (every Droid Core model carries `ModelProvider.FACTORY`), it
 * cannot answer for a BYOK model id that is not in it, and pulling its
 * feature-flag and policy import graph into a span exporter would run that code
 * on the export path.
 *
 * A model whose vendor has no well-known `gen_ai.provider.name` value (GLM,
 * Kimi, MiniMax, Nemotron, and Factory's internal codenames) matches nothing,
 * and the attribute is then omitted rather than guessed.
 */
const PROVIDER_PREFIXES: ReadonlyArray<[RegExp, GenAiProviderName]> = [
  [/^claude/, GenAiProviderName.Anthropic],
  [/^gpt/, GenAiProviderName.OpenAi],
  // OpenAI's reasoning series (o1, o3, o4-mini). Anchored on a digit so it
  // cannot swallow an unrelated id that merely starts with "o".
  [/^o\d+(?:[-.]|$)/, GenAiProviderName.OpenAi],
  [/^gemini/, GenAiProviderName.GcpGemini],
  [/^grok/, GenAiProviderName.XAi],
  [/^deepseek/, GenAiProviderName.DeepSeek],
  [/^mistral/, GenAiProviderName.MistralAi],
];

/**
 * The provider that serves `modelId`, or `undefined` when no well-known
 * semconv value applies. Callers omit the attribute on `undefined`.
 *
 * The id is matched whole and again from its last path segment, so a namespaced
 * BYOK id (`anthropic/claude-sonnet-4-5`) resolves the same as a bare one.
 */
export function deriveProviderName(
  modelId: string | undefined
): GenAiProviderName | undefined {
  if (!modelId) return undefined;
  const normalized = modelId.toLowerCase();
  const candidates = [
    normalized,
    normalized.slice(normalized.lastIndexOf('/') + 1),
  ];
  for (const [prefix, provider] of PROVIDER_PREFIXES) {
    if (candidates.some((candidate) => prefix.test(candidate))) return provider;
  }
  return undefined;
}
