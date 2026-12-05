import { z } from 'zod';

import { LLMModelTier } from '@factory/droid-sdk-core/protocol/llm';

const limits = z
  .record(z.nativeEnum(LLMModelTier), z.number().finite().int().nonnegative())
  .nullable()
  .optional();
export const PremBillingGlobalCapRequestSchema = z.object({ limits });
export const PremBillingIndividualCapRequestSchema = z.object({
  userId: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => !value.includes('/') && value !== '.' && value !== '..'),
  limits,
});
export const PremBillingCapResponseSchema = z.object({ success: z.boolean() });

/**
 * A dollar cap entered as a decimal string with at most two decimals. Parses
 * to whole cents without floating point; `"0"` blocks all usage.
 */
export const UsdCapCentsSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/,
    'Enter a dollar amount with at most two decimals.'
  )
  .transform((amount) => {
    const [whole, fraction = ''] = amount.split('.');
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  });

/**
 * Dollar caps use their own operations so a numeric endpoint can never read a
 * dollar body as a removal. `amountUsd` parses to cents; `null` removes.
 */
export const PremBillingGlobalDollarCapRequestSchema = z.object({
  amountUsd: UsdCapCentsSchema.nullable(),
});
export const PremBillingIndividualDollarCapRequestSchema =
  PremBillingIndividualCapRequestSchema.pick({ userId: true }).extend({
    amountUsd: UsdCapCentsSchema.nullable(),
  });

export const PremBillingGlobalDollarCapResponseSchema = z.object({
  /** `null` means no global cap is set. */
  limitCents: z.number().int().nullable(),
});

/** One page of per-user dollar caps, ordered by user ID. */
export const PremBillingIndividualDollarCapsResponseSchema = z.object({
  users: z.array(
    z.object({ userId: z.string(), limitCents: z.number().int() })
  ),
  nextCursor: z.string().nullable(),
});

/**
 * The caller's estimated spend this window, rounded down to whole cents, and
 * the dollar cap that applies to them (`null` when none does).
 */
export const PremDollarSpendResponseSchema = z.object({
  windowStart: z.number(),
  windowEnd: z.number(),
  spendCents: z.number().int(),
  limitCents: z.number().int().nullable(),
});
