// SDK-local: the result of running a client-side hook. The hook output
// contract it extends is owned by @factory/droid-sdk-core.
import { z } from 'zod';

import { DroidHookOutputSchema } from '@factory/droid-sdk-core/protocol/droid/schemas/cli';

export const DroidHookExecutionResultSchema = DroidHookOutputSchema.extend({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
});

export type DroidHookExecutionResult = z.infer<
  typeof DroidHookExecutionResultSchema
>;
