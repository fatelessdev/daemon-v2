import { z } from 'zod';

/**
 * One worker dispatch persisted in the pool state file. Optional fields fall
 * back to defaults so records written by older daemons still parse.
 */
export const SfPoolDispatchRecordSchema = z.object({
  activityId: z.string(),
  workstreamId: z.string(),
  workstreamSlug: z.string().catch(''),
  sessionId: z.string(),
  workerId: z.string().catch(''),
  /**
   * Worker slot lane (`0..workerConcurrency-1`) whose per-repo worktrees this
   * worker owns. Set only for workstreams with cloned repos; undefined
   * otherwise, including legacy (pre-worktree) records, which therefore occupy
   * no lane and never collide with new allocations. Freed for reuse when the
   * session dies or the activity is recovered.
   */
  slotIndex: z.number().optional().catch(undefined),
  dispatchedAt: z.string().catch(() => new Date(0).toISOString()),
});

/**
 * The pool state file as read from disk. Entries are validated one at a time,
 * so a malformed dispatch record or warned id is dropped instead of discarding
 * the whole file.
 */
export const SfPoolStateFileSchema = z.object({
  dispatches: z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const record = SfPoolDispatchRecordSchema.safeParse(item);
      return record.success ? [record.data] : [];
    })
  ),
  identityWarned: z
    .array(z.unknown())
    .catch([])
    .transform((ids) =>
      ids.flatMap((id) => (typeof id === 'string' ? [id] : []))
    ),
});
