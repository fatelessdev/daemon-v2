import z from 'zod';

import { JsonRpcBaseRequestSchema } from '../../shared';
import { SESSION_GOAL_MAX_CONTINUATIONS } from '../constants';
import { DaemonDroidMethod } from './enums';

/**
 * A session's goal, as the daemon hosting the session reports it: each time
 * the session's agent stops on its own after the turn the goal was set in
 * has ended, `prompt` is sent to the session again, `maxContinuations` times
 * at most. `continuations` counts the ones already spent; a goal that has
 * spent them all is still reported until the next turn that ends on its
 * own, which is normally the turn of its last continuation. The daemon holds
 * a goal in memory and nowhere else, so it ends when that daemon stops
 * hosting the session; a session has at most one.
 */
export const SessionGoalSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  maxContinuations: z.number().int().positive(),
  continuations: z.number().int().nonnegative(),
});

export const DaemonCreateSessionGoalRequestParamsSchema = z.object({
  sessionId: z.string().min(1),
  prompt: z.string().min(1),
  maxContinuations: z
    .number()
    .int()
    .positive()
    .max(SESSION_GOAL_MAX_CONTINUATIONS),
  /**
   * The id of the message that opened the turn the call was made in, which
   * is that turn's id. The session's worker fills it; it is no input of the
   * agent's call. The daemon continues the goal only after the worker
   * reports that turn's end, so a goal set in a turn that a Stop already
   * ended, or set before an earlier turn's end was read, continues nothing
   * that turn did not.
   */
  messageId: z.string().min(1),
});

/**
 * Sets the session's goal in place of the one it had. A daemon older than
 * goals answers it as an unknown method, which `DaemonClient` in
 * `@factory/daemon-sdk` raises as `DaemonMethodUnsupportedError`.
 */
export const DaemonCreateSessionGoalRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CREATE_SESSION_GOAL),
    params: DaemonCreateSessionGoalRequestParamsSchema,
  });

export const DaemonCreateSessionGoalResultSchema = z.object({
  goal: SessionGoalSchema,
});

export const DaemonCancelSessionGoalRequestParamsSchema = z.object({
  sessionId: z.string().min(1),
  goalId: z.string().min(1),
});

export const DaemonCancelSessionGoalRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CANCEL_SESSION_GOAL),
    params: DaemonCancelSessionGoalRequestParamsSchema,
  });

/**
 * `cancelled` is true when `goalId` names the goal the daemon holds for
 * the session: this call ended it and withdrew the continuation still
 * waiting for it in the worker's queue. It is false for any other id, which
 * ends nothing: one never issued, a goal already over, or another goal's
 * while the session's own keeps running. A continuation a turn has already
 * taken still runs, and nothing follows it.
 */
export const DaemonCancelSessionGoalResultSchema = z.object({
  cancelled: z.boolean(),
});
