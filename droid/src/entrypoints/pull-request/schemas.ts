import { z } from 'zod';

import { PullRequestDiffQuerySchema } from '@factory/common/api/pull-requests';

/** Options of `droid pull-request manifest-read`. */
export const ManifestReadOptionsSchema = PullRequestDiffQuerySchema.pick({
  url: true,
}).extend({
  /** The number the review page shows beside the layer. */
  layer: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .optional(),
});
