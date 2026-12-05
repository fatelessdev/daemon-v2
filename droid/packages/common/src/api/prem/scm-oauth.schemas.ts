import { z } from 'zod';

/** The callback ticket the hand-off deep link carried back to the desktop app. */
export const FinishScmOAuthRequestSchema = z.object({
  ticket: z.string().min(1),
});

/**
 * What the desktop app does next: navigates to `path`, opens `providerUrl`
 * in the system browser for the connection's next step, or shows `message`
 * because the connection was not made.
 */
export const FinishScmOAuthResponseSchema = z.object({
  path: z.string().optional(),
  providerUrl: z.string().optional(),
  message: z.string().optional(),
});
