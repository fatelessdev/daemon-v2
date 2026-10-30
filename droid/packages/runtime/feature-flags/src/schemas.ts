import { z } from 'zod';

import { ProviderRoutingOrderingSchema } from '@factory/common/feature-flags';

export const ProviderRoutingCacheSchema = ProviderRoutingOrderingSchema.extend({
  fetchedAt: z.string().optional(),
  primaryHeldAt: z
    .object({
      defaults: z.record(z.string(), z.string()),
      models: z.record(z.string(), z.string()),
    })
    .optional(),
}).passthrough();

/**
 * Principal-scoped feature flags and configs persisted locally. Statsig
 * evaluates gates per user inside an org, so the snapshot is keyed by both;
 * `orgId` is absent for a user with no organization.
 */
export const FeatureFlagsDiskCacheSchema = z.object({
  /** Absent from the org-keyed snapshots CLI < 0.212 writes. */
  userId: z.string().optional(),
  orgId: z.string().optional(),
  origin: z.string().optional(),
  flags: z.record(z.string(), z.boolean()),
  configs: z.record(z.string(), z.unknown()),
});

export type FeatureFlagsDiskCache = z.output<
  typeof FeatureFlagsDiskCacheSchema
>;
