import { z } from 'zod';

import { PremUserIntegrationSchema } from '../../../integrations/schemas';

/** Wire compatibility is independent of the retired managed-settings field. */
export const PremUserIntegrationAvailabilityResponseSchema = z.object({
  disabledUserIntegrations: z.record(z.string(), z.boolean()),
});

export const PremSetUserIntegrationAvailabilityRequestSchema = z.object({
  integration: PremUserIntegrationSchema,
  enabled: z.boolean(),
});
