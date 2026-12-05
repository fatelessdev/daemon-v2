import { z } from 'zod';

import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';

import { PREM_ORGANIZATION_BINDINGS_MAX_PER_REQUEST } from './constants';

const PREM_ORGANIZATION_BINDING_ID_MAX_LENGTH = 128;

const PremOrganizationBindingEntrySchema = z
  .object({
    organizationId: z.string().min(1),
    hybridStorageBound: z.boolean(),
  })
  .strip();

/** Organizations whose hybrid-storage binding a Prem service path needs. */
export const PremOrganizationBindingsRequestSchema = z
  .object({
    organizationIds: z
      .array(z.string().min(1).max(PREM_ORGANIZATION_BINDING_ID_MAX_LENGTH))
      .min(1)
      .max(PREM_ORGANIZATION_BINDINGS_MAX_PER_REQUEST),
  })
  .strip();

/**
 * Each found organization's binding, read from its Global organization
 * record. An organization Global has no record for is omitted, and unreadable
 * entries are skipped individually so callers treat only those organizations
 * as unknown rather than failing the whole batch.
 */
export const PremOrganizationBindingsResponseSchema = z
  .object({
    organizations: readableListSchema(PremOrganizationBindingEntrySchema),
  })
  .strip();
