import { z } from 'zod';

export const connectAppSchema = z.object({
  app: z
    .string()
    .optional()
    .describe(
      'The third-party connector slug to connect (e.g. "linear", "github", "notion"), not an MCP server name. Omit to list the slugs of every connector the user can connect; that mode returns slugs, not connect links.'
    ),
});

export type ConnectAppParams = z.infer<typeof connectAppSchema>;
