import { z } from 'zod';

import { FactoryRegion } from '../../shared';
import { SingleDocumentIdSchema } from '../../shared/schemas';

const documentId = z.string().min(1).max(512).pipe(SingleDocumentIdSchema);
const CAP_PAGE_MAX = 200;
const page = {
  after: documentId.optional(),
  limit: z.number().int().min(1).max(CAP_PAGE_MAX).default(CAP_PAGE_MAX),
};

/** One page of per-user dollar caps; `limit` arrives as query text. */
export const PremBillingIndividualDollarCapsQuerySchema = z.object({
  ...page,
  limit: z.coerce.number().int().min(1).max(CAP_PAGE_MAX).default(CAP_PAGE_MAX),
});

/** Bounded projections, never a dump of the organization's configuration row. */
export const PremUsageLimitCapsReadRequestSchema = z.object({
  organizationId: documentId,
  region: z.nativeEnum(FactoryRegion),
  selection: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('global') }),
    z.object({
      kind: z.literal('principal'),
      userId: documentId,
      directoryGroups: z.array(documentId).max(1000).default([]),
    }),
    z.object({ kind: z.literal('users'), ...page }),
    z.object({ kind: z.literal('groups'), ...page }),
  ]),
  /**
   * The `UsageLimitUnit` of the caps to read; absent means tokens. Dollar caps
   * are whole cents. Spelled out because `@factory/server` depends on this
   * package, and Prem compares against the enum, so a renamed value fails to
   * compile there.
   */
  unit: z.enum(['tokens', 'usd_cents']).optional(),
});

// Tier names may grow independently of this reader's release.
const tierLimits = z.record(z.string(), z.number());

export const PremUsageLimitCapsReadResponseSchema = z.object({
  configPresent: z.boolean(),
  globalUserLimit: tierLimits.nullable(),
  userLimits: z.record(z.string(), tierLimits),
  groupLimits: z.record(z.string(), tierLimits),
  nextCursor: z.string().nullable(),
});

/** Monthly, org-local ledger projections for retained Backend composition. */
export const PremUsageLimitUsageReadRequestSchema = z
  .object({
    organizationId: documentId,
    region: z.nativeEnum(FactoryRegion),
    windowStart: z.number().int().min(0).max(8_640_000_000_000_000),
    windowEnd: z.number().int().min(0).max(8_640_000_000_000_000),
    /** Ignored for dollars, which always count BYOK. */
    includeBYOK: z.boolean(),
    userIds: z.array(documentId).min(1).max(200),
    /** As on the caps read: `usd_cents` sums billed spend in cents. */
    unit: z.enum(['tokens', 'usd_cents']).optional(),
    /** The billing root whose commit run-out periods price dollar spend. */
    rootOrganizationId: documentId.optional(),
  })
  .refine(
    ({ windowStart, windowEnd }) =>
      windowEnd >= windowStart &&
      windowEnd - windowStart <= 32 * 24 * 60 * 60 * 1000,
    'Expected a window of at most 32 days.'
  )
  .refine(
    ({ unit, rootOrganizationId }) =>
      unit !== 'usd_cents' || !!rootOrganizationId,
    'Expected the billing root organization for a dollar read.'
  );

/** Each requested principal's monthly usage as admission counts it, in the requested unit. */
export const PremUsageLimitUsageReadResponseSchema = z.object({
  users: z.record(z.string(), z.number()),
  /** The unit `users` is in. A Prem without this field ignores `unit` and answers in tokens. */
  unit: z.string().optional(),
});
