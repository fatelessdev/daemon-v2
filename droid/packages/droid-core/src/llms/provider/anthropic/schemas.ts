import { z } from 'zod';

/** Body of an Anthropic SSE `error` event, carried on `APIError.error`. */
export const StreamErrorBodySchema = z.object({
  error: z.object({ message: z.string() }),
});
