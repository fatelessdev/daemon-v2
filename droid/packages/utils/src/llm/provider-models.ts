import { LlmProxyPath } from '@factory/common/api/llm-proxy';
import { InferenceRegion } from '@factory/common/shared';
import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';

import { MODEL_REGISTRY } from './model-registry';
import { getAvailableProvidersForModel } from './provider-regions';

import type { CaseCheck, ProviderModels } from './types';

/**
 * Static stand-in for the live flag service: the control plane resolves flags
 * against Statsig per org, but this preflight has no org or flag service, so a
 * flag counts as enabled once its rollout default is on. A flag that is staged
 * (default off) may already be live for some orgs, which is why staged
 * deprecations are surfaced separately instead of passing silently.
 */
const isFlagEnabledByDefault = (flag: { defaultValue: boolean }): boolean =>
  flag.defaultValue;

/**
 * Proxy route each API provider is dispatched through, mirroring the provider
 * branches in the on-prem proxy's handlers. A provider the registry advertises
 * but the proxy has no branch for reaches the control plane instead, which
 * looks like a pass unless the trace is read.
 */
const PROVIDER_ROUTES: Partial<Record<ApiProvider, LlmProxyPath[]>> = {
  [ApiProvider.ANTHROPIC]: [LlmProxyPath.AnthropicMessages],
  [ApiProvider.VERTEX_ANTHROPIC]: [LlmProxyPath.AnthropicMessages],
  [ApiProvider.BEDROCK_ANTHROPIC]: [LlmProxyPath.AnthropicMessages],
  [ApiProvider.AZURE_ANTHROPIC]: [LlmProxyPath.AnthropicMessages],
  [ApiProvider.SNOWFLAKE]: [
    LlmProxyPath.AnthropicMessages,
    LlmProxyPath.OpenAIResponses,
  ],
  [ApiProvider.FIREWORKS]: [
    LlmProxyPath.AnthropicMessages,
    LlmProxyPath.OpenAIChatCompletions,
  ],
  [ApiProvider.BASETEN]: [LlmProxyPath.OpenAIChatCompletions],
  [ApiProvider.TOGETHER]: [LlmProxyPath.OpenAIChatCompletions],
  [ApiProvider.GOOGLE]: [
    LlmProxyPath.OpenAIChatCompletions,
    LlmProxyPath.GeminiGenerate,
  ],
  [ApiProvider.OPENAI]: [LlmProxyPath.OpenAIResponses],
  [ApiProvider.AZURE_OPENAI]: [LlmProxyPath.OpenAIResponses],
  [ApiProvider.BEDROCK_OPENAI]: [LlmProxyPath.OpenAIResponses],
  [ApiProvider.DATABRICKS]: [
    LlmProxyPath.OpenAIResponses,
    LlmProxyPath.OpenAIChatCompletions,
  ],
  [ApiProvider.XAI]: [LlmProxyPath.OpenAIResponses],
};

/**
 * Groups every registry model under each API provider it advertises in
 * `inferenceRegion`. Providers are resolved the same way the control plane's validate
 * call does — `regionOverrides` are authoritative, otherwise the base list
 * intersected with the providers available in the region — so an EU-only
 * restriction (e.g. a model pinned to Bedrock in the EU) is reflected here
 * instead of failing mid-run with an opaque 400.
 */
export function collectProviderModels(
  inferenceRegion: InferenceRegion = InferenceRegion.Global
): ProviderModels[] {
  const byProvider = new Map<string, ProviderModels>();

  for (const model of Object.values(MODEL_REGISTRY)) {
    const providers = getAvailableProvidersForModel(
      model.id,
      inferenceRegion,
      isFlagEnabledByDefault
    );
    for (const apiProvider of providers) {
      const entry = byProvider.get(apiProvider) ?? {
        apiProvider,
        models: [],
        hardDeprecatedModels: [],
        stagedDeprecationModels: [],
        routes: PROVIDER_ROUTES[apiProvider] ?? [],
      };
      // A missing gate means the retirement has completed and is
      // unconditional. A default-off gate is still staged.
      const hardDeprecation = model.deprecation?.hard;
      const hardDeprecationFlag = hardDeprecation?.featureFlag;
      if (
        hardDeprecation &&
        (!hardDeprecationFlag || hardDeprecationFlag.defaultValue)
      ) {
        entry.hardDeprecatedModels.push(model.id);
      } else {
        entry.models.push(model.id);
        if (hardDeprecationFlag) entry.stagedDeprecationModels.push(model.id);
      }
      byProvider.set(apiProvider, entry);
    }
  }

  return [...byProvider.values()]
    .map((entry) => ({
      ...entry,
      models: [...entry.models].sort(),
      hardDeprecatedModels: [...entry.hardDeprecatedModels].sort(),
      stagedDeprecationModels: [...entry.stagedDeprecationModels].sort(),
    }))
    .sort((a, b) => a.apiProvider.localeCompare(b.apiProvider));
}

/**
 * Splits a `<provider>:<model>,...` matrix into the entries that cannot run in
 * `inferenceRegion`: pairs no model advertises there, models blocked by an enforced
 * hard deprecation, and pairs the control plane accepts but the on-prem proxy
 * has no route for. Pairs whose retirement is staged behind a flag still run,
 * but are reported so a matrix does not silently depend on a model
 * mid-deprecation.
 */
export function checkCases(
  rawCases: string,
  inferenceRegion: InferenceRegion = InferenceRegion.Global
): CaseCheck {
  const cases = collectProviderModels(inferenceRegion);
  const unroutable: string[] = [];
  const hardDeprecated: string[] = [];
  const stagedDeprecation: string[] = [];
  const unservedByPrem: string[] = [];

  for (const entry of rawCases.split(',').map((value) => value.trim())) {
    if (!entry) continue;

    const separatorIndex = entry.indexOf(':');
    const apiProvider =
      separatorIndex === -1 ? '' : entry.slice(0, separatorIndex).trim();
    const model =
      separatorIndex === -1 ? '' : entry.slice(separatorIndex + 1).trim();

    const providerModels = cases.find(
      (candidate) => candidate.apiProvider === apiProvider
    );
    if (!providerModels || !model) {
      unroutable.push(entry);
      continue;
    }

    if (providerModels.hardDeprecatedModels.includes(model)) {
      hardDeprecated.push(entry);
      continue;
    }
    if (!providerModels.models.includes(model)) {
      unroutable.push(entry);
      continue;
    }
    if (providerModels.stagedDeprecationModels.includes(model)) {
      stagedDeprecation.push(entry);
    }

    if (providerModels.routes.length === 0) unservedByPrem.push(entry);
  }

  return { unroutable, hardDeprecated, stagedDeprecation, unservedByPrem };
}
