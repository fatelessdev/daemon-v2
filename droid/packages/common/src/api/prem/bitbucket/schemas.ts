import { z } from 'zod';

import { IntegrationType } from '../../../integrations/enums';

/** Bitbucket integrations served by customer-hosted Factory Private. */
export const PremBitbucketIntegrationSchema = z.enum([
  IntegrationType.BITBUCKET,
  IntegrationType.BITBUCKET_DC,
]);

/**
 * A discovered repository. `defaultBranch` is `main` when Bitbucket reports
 * none, matching the hosted backend.
 */
export const PremBitbucketRepositorySchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  organizationName: z.string(),
  url: z.string(),
  defaultBranch: z.string(),
  enabled: z.boolean(),
});

/**
 * Enables or disables one repository, or every repository when
 * `repositoryId` is omitted. A stale `generation` is rejected with 409.
 */
export const PremBitbucketSelectionRequestSchema = z.object({
  generation: z.string().min(1),
  repositoryId: z.string().min(1).optional(),
  enabled: z.boolean(),
});
