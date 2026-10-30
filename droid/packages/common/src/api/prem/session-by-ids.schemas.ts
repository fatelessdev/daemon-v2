import { z } from 'zod';

import { CloudSyncPinnedSessionsResponseSchema } from './schemas';
import { MAX_SESSION_LIST_ITEMS_BY_IDS } from '../sessions/constants';

/** Both comma-separated and repeated IDs retain the caller's ranking. */
export const CloudSyncSessionsByIdsQuerySchema = z.object({
  sessionIds: z
    .union([z.string(), z.array(z.string())])
    .transform((values) => [
      ...new Set(
        (typeof values === 'string' ? [values] : values)
          .flatMap((value) => value.split(','))
          .map((value) => value.trim())
          .filter(Boolean)
      ),
    ])
    .pipe(
      z
        .array(z.string().min(1).max(1500))
        .min(1)
        .max(MAX_SESSION_LIST_ITEMS_BY_IDS)
    ),
  // Billing may name archived, unstarted and untitled rows, never retired data.
  includeHidden: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

/** Reuse the tolerant saved-metadata projection and isolate unreadable rows. */
export const CloudSyncSessionsByIdsResponseSchema = z.object({
  sessions: CloudSyncPinnedSessionsResponseSchema.shape.sessions.unwrap(),
  // Present only for the opt-in, so a newer reader detects an older peer
  // ignoring the query rather than silently losing historical metadata.
  includeHidden: z.boolean().optional(),
});
