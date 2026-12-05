import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { SERVICE_ACCOUNT_ID_PREFIX } from '../service-accounts/constants';
import { SHARED_USAGE_LIMIT_BATCH_MAX } from './constants';
import { premIdSchema } from './schemas';
import { UsdCapCentsSchema } from './usage-limit-admin.schemas';

/** A cap belongs to the caller's root and applies only to people; service
 * accounts are scoped to one organization. */
export const SharedUsageLimitPrincipalParamsSchema = z.object({
  principalId: premIdSchema
    .refine(
      (id) => !id.startsWith(SERVICE_ACCOUNT_ID_PREFIX),
      'Shared usage limits apply only to people.'
    )
    // Caps are stored in a JSON object keyed by principal ID. Assigning this
    // key replaces the object's prototype instead of storing a cap.
    .refine((id) => id !== '__proto__', 'This principal ID is reserved.'),
});

/**
 * Shared-cap wire contract. Every amount (`limit`, `used`, `remaining`) is in
 * normalized Factory tokens, the same unit as per-organization caps; the web UI
 * shows them as millions of credits. Times are epoch milliseconds.
 */
export const SetSharedUsageLimitRequestSchema = z.object({
  /** The new monthly cap; `0` blocks all usage and `null` removes the cap. */
  limit: z
    .number()
    .finite()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable(),
});

/** Dollar twin of `SetSharedUsageLimitRequestSchema`; `amountUsd` parses to cents. */
export const SetSharedUsageDollarLimitRequestSchema = z.object({
  amountUsd: UsdCapCentsSchema.nullable(),
});

/** Principal IDs are checked per entry so one bad row does not reject the batch. */
export const SetSharedUsageLimitsRequestSchema = z.object({
  principals: z
    .array(
      z.object({
        principalId: z.string().min(1).max(256),
        limit: SetSharedUsageLimitRequestSchema.shape.limit,
      })
    )
    .min(1)
    .max(SHARED_USAGE_LIMIT_BATCH_MAX)
    .refine(
      (entries) =>
        new Set(entries.map((entry) => entry.principalId)).size ===
        entries.length,
      'Each principal can appear only once.'
    ),
});

const SharedUsageLimitEntrySchema = z.object({
  principalId: z.string(),
  limit: z.number().nullable(),
});

export const SetSharedUsageLimitsResponseSchema = z.object({
  updated: z.array(SharedUsageLimitEntrySchema),
  errors: z.array(z.object({ principalId: z.string(), error: z.string() })),
});

export const SharedUsageLimitListResponseSchema = z.object({
  principals: z.array(SharedUsageLimitEntrySchema),
});

/** Budget configuration only: never includes recorded usage or participation. */
export const SharedUsageLimitConfigSchema = wireRole(
  z.object({
    rootOrganizationId: z.string(),
    principalId: z.string(),
    /** `null` means no shared cap is set, not a cap of zero. */
    limit: z.number().nullable(),
  }),
  'read'
);

export const SharedUsageLimitSummarySchema =
  SharedUsageLimitConfigSchema.extend({
    /** Usage across the root and every sub-organization in this window. */
    used: z.number(),
    /** Never negative; `null` exactly when `limit` is `null`. */
    remaining: z.number().nullable(),
    /** Start of the billing month, inclusive. */
    windowStart: z.number(),
    /** Start of the next billing month (exclusive), when usage resets. */
    windowEnd: z.number(),
  });

export const SharedUsageLimitSelfResponseSchema = z.object({
  /** The active organization's own effective cap and usage this window;
   * `limit: null` means that organization sets no cap. */
  local: z.object({
    organizationId: z.string(),
    limit: z.number().nullable(),
    used: z.number(),
  }),
  shared: SharedUsageLimitSummarySchema,
});

export const SharedUsageLimitWriteResponseSchema = z.object({
  success: z.literal(true),
});

/** Acknowledges only the shared check, not local or content-policy admission. */
export const SharedUsageLimitAdmissionResponseSchema = z.object({
  allowed: z.boolean(),
});

/**
 * Dollar twins of the shared-cap reads, for organizations whose caps are set
 * in dollars. Caps are whole US cents. Spend is the estimated contract spend
 * in this window, rounded down to whole cents.
 */
const SharedUsageDollarLimitEntrySchema = z.object({
  principalId: z.string(),
  limitCents: z.number().int().nullable(),
});

export const SharedUsageDollarLimitListResponseSchema = z.object({
  principals: z.array(SharedUsageDollarLimitEntrySchema),
});

export const SharedUsageDollarLimitConfigSchema = wireRole(
  z.object({
    rootOrganizationId: z.string(),
    principalId: z.string(),
    /** `null` means no shared cap is set, not a cap of zero. */
    limitCents: z.number().int().nullable(),
  }),
  'read'
);

export const SharedUsageDollarLimitSummarySchema =
  SharedUsageDollarLimitConfigSchema.extend({
    spendCents: z.number().int(),
    /** Never negative; `null` exactly when `limitCents` is `null`. */
    remainingCents: z.number().int().nullable(),
    windowStart: z.number(),
    windowEnd: z.number(),
  });

export const SharedUsageDollarLimitSelfResponseSchema = z.object({
  local: z.object({
    organizationId: z.string(),
    limitCents: z.number().int().nullable(),
    spendCents: z.number().int(),
  }),
  shared: SharedUsageDollarLimitSummarySchema,
});
