import { OnboardingFreePlanProvider } from './enums';
import { IntegrationType } from '../../integrations/enums';

import type { ModelProviderIntegrationType } from '../../integrations/types';

/**
 * Sessions with a Droid response after which a user no longer sees starter
 * suggestions. The backend stops counting at this number.
 */
export const STARTER_SUGGESTIONS_SESSION_LIMIT = 3;

/** The model-provider connection each Free plan provider signs in through. */
export const ONBOARDING_FREE_PLAN_PROVIDER_INTEGRATIONS: Readonly<
  Record<OnboardingFreePlanProvider, ModelProviderIntegrationType>
> = {
  [OnboardingFreePlanProvider.ChatGpt]: IntegrationType.CHATGPT,
};
