import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import {
  isOpenAIModelString,
  resolveCustomModelCapabilityId,
} from '@factory/utils/llm';
import { isDerivedCustomModel } from '@factory/utils/models';

import { getI18n } from '@/i18n';

import type { CustomModel } from '@factory/common/settings';

const ANTHROPIC_MODEL_PATTERNS = [/claude/i, /haiku/i, /sonnet/i, /opus/i];

interface ByokProviderMismatch {
  suggestedProvider: ModelProvider.OPENAI | ModelProvider.ANTHROPIC;
}

/**
 * Detect, without side effects, whether a BYOK custom model's name strongly
 * implies a provider type different from the one it is configured with.
 *
 * This is the deterministic, in-codebase signal behind both the pre-flight
 * warning ({@link validateByokProviderConfig}) and the failure-path guidance
 * ({@link getByokProviderMismatchGuidance}): a single source of truth so the
 * two paths can never disagree on what counts as a mismatch.
 */
function detectByokProviderMismatch(
  customModel: CustomModel
): ByokProviderMismatch | undefined {
  // A row derived from a model provider entry takes its wire from the
  // provider registry, so the user has no provider field to correct.
  if (isDerivedCustomModel(customModel)) return undefined;
  const { model, provider } = customModel;

  // Model name looks like an OpenAI model but provider is not "openai".
  if (provider !== ModelProvider.OPENAI && isOpenAIModelString(model)) {
    return { suggestedProvider: ModelProvider.OPENAI };
  }

  // Model name looks like a Claude model but provider is not "anthropic".
  if (
    provider !== ModelProvider.ANTHROPIC &&
    provider !== ModelProvider.BEDROCK_CONVERSE &&
    ANTHROPIC_MODEL_PATTERNS.some((p) => p.test(model))
  ) {
    return { suggestedProvider: ModelProvider.ANTHROPIC };
  }

  return undefined;
}

function buildByokMismatchGuidance(
  mismatch: ByokProviderMismatch,
  customModel: CustomModel
): string {
  const { model, provider } = customModel;
  if (mismatch.suggestedProvider === ModelProvider.OPENAI) {
    return getI18n().t('errors:agent.byokOpenAIMismatch', { model, provider });
  }
  return getI18n().t('errors:agent.byokAnthropicMismatch', { model, provider });
}

/**
 * Validate BYOK custom model provider configuration and return a warning
 * message if the model name suggests a different provider should be used.
 *
 * Side-effecting: logs the mismatch (used as a one-time pre-flight warning on
 * the first message). For the failure path, use
 * {@link getByokProviderMismatchGuidance}, which returns the same guidance
 * without re-logging on every errored turn.
 */
export function validateByokProviderConfig(
  customModel: CustomModel
): string | undefined {
  const mismatch = detectByokProviderMismatch(customModel);
  if (!mismatch) return undefined;

  const { model, provider } = customModel;
  if (mismatch.suggestedProvider === ModelProvider.OPENAI) {
    logWarn('[BYOK] Model name suggests OpenAI but provider is different', {
      modelId: model,
      apiProvider: provider,
      correctedApiProvider: 'openai',
    });
  } else {
    logWarn('[BYOK] Model name suggests Anthropic but provider is different', {
      modelId: model,
      apiProvider: provider,
      correctedApiProvider: 'anthropic',
    });
  }

  return buildByokMismatchGuidance(mismatch, customModel);
}

/**
 * Notice for a custom model that inherits no built-in behavior (no
 * `baseModelId` and no fuzzy match on its upstream name). Such models run
 * without inheriting model-specific prompts, tools, reasoning metadata, or
 * Script mode eligibility.
 */
export function getByokUnmappedModelNotice(
  customModel: CustomModel
): string | undefined {
  if (resolveCustomModelCapabilityId(customModel) !== undefined) {
    return undefined;
  }
  return getI18n().t('errors:agent.byokUnmappedModel', {
    model: customModel.displayName || customModel.model,
  });
}

/**
 * Return the provider-mismatch guidance for a BYOK custom model without
 * logging. Used when surfacing a failed request so the user sees the same
 * actionable "set provider to X" guidance as the pre-flight warning, even
 * when they missed or dismissed it.
 */
export function getByokProviderMismatchGuidance(
  customModel: CustomModel
): string | undefined {
  const mismatch = detectByokProviderMismatch(customModel);
  if (!mismatch) return undefined;
  return buildByokMismatchGuidance(mismatch, customModel);
}
