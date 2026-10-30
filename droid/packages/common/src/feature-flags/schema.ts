import { z } from 'zod';

import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';

const API_PROVIDERS: ReadonlySet<string> = new Set(Object.values(ApiProvider));

/** Provider orders readable by this build; future provider strings are skipped. */
const ServedProviderListSchema = z
  .array(z.string())
  .transform((providers) =>
    providers.filter((provider): provider is ApiProvider =>
      API_PROVIDERS.has(provider)
    )
  );

export const ProviderRoutingOrderingSchema = z.object({
  version: z.number().default(1),
  defaults: z.record(z.string(), ServedProviderListSchema).default({}),
  models: z.record(z.string(), ServedProviderListSchema).default({}),
  blockedProviders: z.record(z.string(), ServedProviderListSchema).default({}),
});

/**
 * Monthly free hours when `free_compute_policy` is unset or invalid. Only a
 * fallback: a person's hours for a month are the value snapshotted into
 * their ledger, so read that, not this, for what someone has.
 */
export const FREE_COMPUTE_MONTHLY_FREE_HOURS_DEFAULT = 15;

/**
 * Free compute settings, resolved per organization at their backend call
 * sites only and never sent to clients. A malformed config falls back to
 * these defaults as a whole.
 */
export const FreeComputePolicySchema = z.object({
  /**
   * Free cloud hours each verified person gets per UTC calendar month. The
   * value is snapshotted into the person's monthly ledger when it is created,
   * so a change applies from the next month.
   */
  monthlyFreeHours: z
    .number()
    .positive()
    // A 31-day month; anything above it is a typo, not a policy.
    .max(31 * 24)
    .default(FREE_COMPUTE_MONTHLY_FREE_HOURS_DEFAULT),
  /** Bump with every change so ledgers record which policy granted them. */
  policyVersion: z.number().int().min(1).default(1),
});
