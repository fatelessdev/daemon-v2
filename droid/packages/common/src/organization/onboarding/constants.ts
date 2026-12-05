import { IntegrationType } from '../../integrations/enums';
import {
  OnboardingAddModelsProvider,
  OnboardingFreePlanProvider,
} from './enums';

import type { ModelProviderIntegrationType } from '../../integrations/types';

/**
 * Sessions with a Droid response after which a user no longer sees starter
 * suggestions. The backend stops counting at this number.
 */
export const STARTER_SUGGESTIONS_SESSION_LIMIT = 3;

/** Users are in the onboarding cohort for this long after signup. */
export const ONBOARDING_COHORT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Client durations saturate at this wire limit rather than losing the event. */
export const MAX_ONBOARDING_SIGNAL_DURATION_MS = 24 * 60 * 60 * 1000;

/** Client model counts saturate at this wire limit rather than losing the event. */
export const MAX_ONBOARDING_MODEL_COUNT = 100;

/**
 * The onboarding funnel's name for each linked subscription account. The
 * `model-availability` observation accepts only these providers.
 */
export const ONBOARDING_LINKED_ACCOUNT_PROVIDERS = {
  [IntegrationType.CHATGPT]: OnboardingAddModelsProvider.ChatGpt,
  [IntegrationType.OPENROUTER]: OnboardingAddModelsProvider.OpenRouter,
  [IntegrationType.GITHUB_COPILOT]: OnboardingAddModelsProvider.GitHubCopilot,
  [IntegrationType.VERCEL_AI_GATEWAY]:
    OnboardingAddModelsProvider.VercelAiGateway,
} as const satisfies Partial<
  Record<ModelProviderIntegrationType, OnboardingAddModelsProvider>
>;

/** The model-provider connection each Free plan provider signs in through. */
export const ONBOARDING_FREE_PLAN_PROVIDER_INTEGRATIONS: Readonly<
  Record<OnboardingFreePlanProvider, ModelProviderIntegrationType>
> = {
  [OnboardingFreePlanProvider.ChatGpt]: IntegrationType.CHATGPT,
};
