import { z } from 'zod';

import {
  PERSISTED_COUNT,
  PERSISTED_NUMBER,
} from '@/services/snapshots/constants';

const trackedFileSchema = {
  filePath: z.string(),
  toolCallId: z.string().optional(),
};
const fileSchema = z
  .object({
    ...trackedFileSchema,
    contentHash: z.string(),
    size: PERSISTED_NUMBER.nonnegative(),
    capturedAt: PERSISTED_NUMBER,
    mode: PERSISTED_COUNT.optional(),
    target: z.string().optional(),
  })
  .passthrough();
const creationSchema = z
  .object({
    ...trackedFileSchema,
    createdAt: PERSISTED_NUMBER,
    target: z.string().optional(),
  })
  .passthrough();
const deletionSchema = z
  .object({ ...trackedFileSchema, deletedAt: PERSISTED_NUMBER })
  .passthrough();

/**
 * The session manifest as read from disk. A loaded manifest is saved back
 * whole, so every level keeps the keys it does not know: a newer CLI's field
 * survives a round trip through this one.
 */
export const manifestSchema = z
  .object({
    sessionId: z.string(),
    version: z.literal(1),
    createdAt: PERSISTED_NUMBER,
    lastAccessedAt: PERSISTED_NUMBER,
    boundaries: z.array(
      z
        .object({
          messageId: z.string(),
          messageIndex: PERSISTED_COUNT,
          timestamp: PERSISTED_NUMBER,
          files: z.array(fileSchema),
          deletions: z.array(deletionSchema).default([]),
          creations: z.array(creationSchema).default([]),
          totalSize: PERSISTED_NUMBER.nonnegative(),
          pending: z
            .object({
              files: z.array(fileSchema),
              creations: z.array(creationSchema),
            })
            .passthrough()
            .optional(),
        })
        .passthrough()
    ),
    // Nothing here reads these two. Older CLIs require them and start over
    // from an empty manifest without them, so they persist as loaded.
    oldestAvailableBoundaryIndex: PERSISTED_COUNT,
    evictedBoundaryCount: PERSISTED_COUNT,
  })
  .passthrough();
