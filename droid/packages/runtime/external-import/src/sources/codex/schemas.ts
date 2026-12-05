import { z } from 'zod';

/** The fields of a rollout line a record keeps; the payload is read later, by type. */
export const RolloutLineSchema = z.object({
  type: z.string(),
  payload: z.record(z.unknown()),
  timestamp: z.unknown(),
  ordinal: z.number().finite().optional().catch(undefined),
});

export const SessionIndexLineSchema = z.object({
  id: z.string().min(1),
  thread_name: z.string(),
  updated_at: z.unknown(),
});
