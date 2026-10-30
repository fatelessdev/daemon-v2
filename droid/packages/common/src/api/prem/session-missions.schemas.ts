import { z } from 'zod';

import { DroidExecutionStatus } from '../../session/enums';

/** Organization-visible metadata only; opening a mission still checks session access. */
export const CloudSyncMissionsResponseSchema = z.object({
  missions: z.array(
    z.object({
      /** The orchestrator session id, which is also the mission id. */
      id: z.string(),
      /** Empty when the mission has not been titled yet. */
      title: z.string(),
      /** Team chosen when the mission started; unset for company-wide missions. */
      teamId: z.string().optional(),
      ownerId: z.string(),
      droidStatus: z
        .nativeEnum(DroidExecutionStatus)
        .optional()
        .catch(undefined),
      archived: z.boolean(),
      /** Epoch milliseconds of the orchestrator's latest activity. */
      updatedAt: z.number(),
    })
  ),
  /** True when the scan stopped at its ceiling, so older missions may be missing. */
  truncated: z.boolean(),
});
