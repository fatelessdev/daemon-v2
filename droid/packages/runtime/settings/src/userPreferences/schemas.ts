import { z } from 'zod';

import {
  GetUserPreferencesResponseSchema,
  UpdateUserPreferencesResponseSchema,
  UserPreferencesSchema,
} from '@factory/common/api/prem';

const UserPreferencesAcknowledgementFields = {
  updatedAt: UpdateUserPreferencesResponseSchema.shape.updatedAt.nullable(),
  acknowledgedSettings: UserPreferencesSchema.nullable().optional(),
};

/** A missing acknowledged snapshot is unknown, including timestamp-only markers. */
const UserPreferencesAcknowledgementSchema = z
  .object({
    ...UserPreferencesAcknowledgementFields,
    pending: z
      .object({ computerKey: z.string().optional() })
      .and(
        z.union([
          z.object({
            kind: z.enum(['conflict', 'recovery']),
            cloud: GetUserPreferencesResponseSchema,
          }),
          z.object({ kind: z.literal('keep-local') }),
        ])
      )
      .optional(),
    /** Acknowledged objects complete only the registered Computer that used them. */
    completedComputers: z.record(z.literal(true)).optional(),
  })
  .strict();

/** One active principal owns the shared file; Computer completion is independent. */
export const CloudUserPreferencesPullMarkerStoreSchema = z
  .object({
    activePrincipal: z.string().optional(),
    principals: z.record(UserPreferencesAcknowledgementSchema),
  })
  .strict();

const CompatibleUserPreferencesAcknowledgementSchema = z.union([
  UserPreferencesAcknowledgementSchema,
  z
    .object({
      ...UserPreferencesAcknowledgementFields,
      pendingCloud: GetUserPreferencesResponseSchema,
    })
    .strict(),
]);

/** Read boundary for the previously released pendingCloud marker shape. */
export const CompatibleCloudUserPreferencesPullMarkerStoreSchema = z
  .object({
    activePrincipal: z.string().optional(),
    principals: z.record(CompatibleUserPreferencesAcknowledgementSchema),
  })
  .strict();
