import { z } from 'zod';

/** Read entries independently so a malformed sibling cannot erase valid rows. */
export const RegistryPayloadSchema = z.object({
  version: z.literal(1).optional(),
  models: z.array(z.unknown()),
});
