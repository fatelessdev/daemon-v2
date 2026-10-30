import { z } from 'zod';

/** Persisted state for applying a staged Windows update on a later launch. */
export const PendingUpdateMarkerSchema = z.object({
  version: z.string(),
  stagedPath: z.string(),
  targetPath: z.string(),
  createdAt: z.string(),
  failedAttempts: z.number().int().nonnegative().optional(),
});
