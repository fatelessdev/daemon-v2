import z from 'zod';

import { DaemonDroidMethod } from './enums';
import { CustomCommandInfoSchema } from '../../droid';
import { JsonRpcBaseRequestSchema } from '../../shared';

// LIST_COMMANDS - get all custom slash commands for a session
const DaemonListCommandsRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonListCommandsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LIST_COMMANDS),
  params: DaemonListCommandsRequestParamsSchema,
});

export const DaemonListCommandsResultSchema = z.object({
  commands: z.array(CustomCommandInfoSchema),
});
