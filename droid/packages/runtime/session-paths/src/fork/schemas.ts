import { z } from 'zod';

import { SessionListingMessageEventSchema } from '@factory/common/session';

/**
 * The fields of a message row the fork reads. A row missing one is skipped
 * like a malformed line; the copied line itself stays verbatim.
 */
export const ForkMessageEventSchema = z.object({
  id: z.string(),
  message: SessionListingMessageEventSchema.shape.message
    .pick({
      role: true,
      systemNotice: true,
      visibility: true,
      hookEventName: true,
    })
    .strip()
    .extend({
      hookParentId: z.string().optional().catch(undefined),
      content: z.union([
        z.string(),
        z.array(
          z.object({
            type: z.unknown(),
            id: z.unknown(),
            tool_use_id: z.unknown(),
            script_execution: z.unknown(),
          })
        ),
      ]),
    }),
});
