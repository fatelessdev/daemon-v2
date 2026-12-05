import { z } from 'zod';

import { USER_LEVEL_INTEGRATIONS } from '../../../integrations/constants';
import { IntegrationType } from '../../../integrations/enums';
import { PremUserIntegrationSchema } from '../../../integrations/schemas';

/** Wire compatibility is independent of the retired managed-settings field. */
export const PremUserIntegrationAvailabilityResponseSchema = z.object({
  disabledUserIntegrations: z.record(z.string(), z.boolean()),
});

export const PremSetUserIntegrationAvailabilityRequestSchema = z.object({
  integration: PremUserIntegrationSchema,
  enabled: z.boolean(),
});

/** Matches what Prem's availability route accepts: every user-level integration. */
export const PremHostedSetUserIntegrationAvailabilityRequestSchema =
  PremSetUserIntegrationAvailabilityRequestSchema.extend({
    integration: z
      .nativeEnum(IntegrationType)
      .refine((integration) => USER_LEVEL_INTEGRATIONS.includes(integration)),
  });
