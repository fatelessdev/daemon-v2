import { z } from 'zod';

import {
  AttentionEventBatchResponseSchema,
  AttentionEventRejectionSchema,
  AttentionEventSchema,
  AttentionSnapshotResponseSchema,
} from '@factory/common/api/inbox';

import { ATTENTION_OUTBOX_FILE_VERSION } from './constants';

/**
 * Client-side readers of the backend responses. The shared schemas are
 * `.strict()` so the backend never emits an undeclared field, but a deployed
 * daemon must keep parsing when a newer backend adds one: a parse failure here
 * is treated as transient and would retry the same batch forever, blocking
 * every event behind it. Unknown keys are therefore stripped, not rejected.
 */
export const AttentionEventBatchResponseClientSchema =
  AttentionEventBatchResponseSchema.extend({
    rejected: z.array(AttentionEventRejectionSchema.strip()),
  }).strip();

export const AttentionSnapshotResponseClientSchema =
  AttentionSnapshotResponseSchema.strip();

/**
 * On-disk shape of one principal's attention outbox. `revisions` keeps the
 * last `sourceRevision` issued per `${requestKind}:${sessionId}:${requestId}`
 * so revisions stay monotonic across daemon restarts. Events are written
 * without `actor` (see `AttentionOutbox`), so a core from before the field
 * still reads the file; the schema accepts it for the in-memory shape.
 */
export const AttentionOutboxFileSchema = z
  .object({
    version: z.literal(ATTENTION_OUTBOX_FILE_VERSION),
    events: z.array(AttentionEventSchema),
    revisions: z.record(z.number().int().min(0)),
  })
  .strict();

export type AttentionOutboxFile = z.infer<typeof AttentionOutboxFileSchema>;
