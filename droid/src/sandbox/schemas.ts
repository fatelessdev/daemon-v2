import { z } from 'zod';

import { PremAuthSnapshotSchema } from '@factory/runtime/auth';

export const WholeProcessCredentialResponseSchema = z.object({
  ok: z.boolean(),
  accessToken: z.string().nullable(),
  activeOrganizationId: z.string().nullable(),
  prem: PremAuthSnapshotSchema.optional(),
  /** The supervisor failed to resolve a token; the child is not signed out. */
  transientFailure: z.boolean().optional().catch(undefined),
});
