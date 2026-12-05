import { z } from 'zod';

import { ServiceAccountIdParamSchema } from '../../v0/service-accounts';

const serviceAccountDeletionTargetSchema = {
  serviceAccountId: ServiceAccountIdParamSchema.shape.serviceAccountId,
};

/**
 * Request body for `POST /api/internal/prem/service-account-deletion`. Each
 * call runs one existing Global owner operation for a managed service-account
 * DELETE that Factory-hosted Prem orchestrates. The organization and actor
 * come only from Global's own authentication of the forwarded caller.
 */
export const PremServiceAccountDeletionStepRequestSchema = z.discriminatedUnion(
  'step',
  [
    z
      .object({
        step: z.literal('delegation_references'),
        ...serviceAccountDeletionTargetSchema,
      })
      .strip(),
    z
      .object({
        step: z.literal('owned_computers'),
        ...serviceAccountDeletionTargetSchema,
      })
      .strip(),
    z
      .object({
        step: z.literal('computer_teardown'),
        ...serviceAccountDeletionTargetSchema,
        computerId: z.string().min(1),
      })
      .strip(),
    z
      .object({
        step: z.literal('api_keys'),
        ...serviceAccountDeletionTargetSchema,
      })
      .strip(),
    z
      .object({
        step: z.literal('git_credentials'),
        ...serviceAccountDeletionTargetSchema,
      })
      .strip(),
    z
      .object({
        step: z.literal('connector_identity'),
        ...serviceAccountDeletionTargetSchema,
        // Only the existing connector identity derivation needs the name.
        serviceAccountName: z.string().min(1),
      })
      .strip(),
  ]
);

/** Whether a agent profile still runs as the account. */
export const PremServiceAccountDelegationReferencesResponseSchema = z
  .object({ referenced: z.boolean() })
  .strip();

/** Every computer the account owns, including unlisted computers. */
export const PremServiceAccountOwnedComputersResponseSchema = z
  .object({ computerIds: z.array(z.string()) })
  .strip();
