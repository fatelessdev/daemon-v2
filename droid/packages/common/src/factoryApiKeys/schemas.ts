import { z } from 'zod';

/**
 * Optional API-key expiration as an epoch-ms timestamp (UTC). When present it
 * must be in the future. Shared by every create-key endpoint so the validation
 * stays consistent.
 */
export const ApiKeyExpiresAtSchema = z
  .number()
  .int()
  .positive()
  .refine((value) => value > Date.now(), {
    message: 'Expiration must be in the future',
  })
  .optional();
