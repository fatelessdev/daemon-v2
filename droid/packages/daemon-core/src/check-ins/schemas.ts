import { z } from 'zod';

/** One session's timer, as stored in the timers file. */
export const CheckInTimerSchema = z.object({
  sessionId: z.string().min(1),
  /** The id of the human message that armed the timer. */
  humanMessageId: z.string().min(1).optional(),
  lastHumanMessageAt: z.number(),
  /** Reset at each clean end-turn after the human message; cleared by a turn cut short. */
  dueAt: z.number().optional(),
  /** Set when the check-in was sent. */
  firedAt: z.number().optional(),
  /** Set when the check at `dueAt` failed. */
  droppedAt: z.number().optional(),
});

export const CheckInTimersFileSchema = z.object({
  version: z.literal(1),
  timers: z.array(z.unknown()),
});
