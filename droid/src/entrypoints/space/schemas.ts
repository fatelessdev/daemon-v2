import { z } from 'zod';

/** A `comment list` cursor: when the last thread shown was started, and its id. */
export const ListCursorSchema = z.object({
  createdAt: z.string(),
  threadId: z.string(),
});
