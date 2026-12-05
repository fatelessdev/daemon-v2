import { z } from 'zod';

/**
 * The start a session's creation leaves in its settings file for the first
 * run of its SessionStart hooks. A `clear` names the session it replaced. A
 * `compact` or a `startup` names none: the previous session of those is the
 * transcript's parent. No settings value holds these keys.
 */
export const PendingSessionStartSchema = z.union([
  z.object({
    pendingSessionStartSource: z.literal('clear'),
    pendingSessionStartPreviousSessionId: z.string(),
  }),
  z.object({
    pendingSessionStartSource: z.enum(['compact', 'startup']),
    pendingSessionStartPreviousSessionId: z.never().optional(),
  }),
]);

export type PendingSessionStart = z.infer<typeof PendingSessionStartSchema>;
