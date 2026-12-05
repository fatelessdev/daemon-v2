import { z } from 'zod';

export const connectAppSchema = z.object({
  app: z
    .string()
    .optional()
    .describe(
      'The third-party connector slug to connect (e.g. "linear", "github", "notion"), not an MCP server name. Omit to list the slugs of every connector the user can connect; that mode returns slugs, not connect links.'
    ),
  reason: z
    .string()
    .optional()
    .describe(
      'Only with `app`. One short, user-facing sentence shown on the connect card that says what connecting this app lets you do for the user in this task, e.g. "Lets me read your open Linear issues and update their status as work lands." Write it in the user\'s language, address the user directly, and keep it under 20 words.'
    ),
});
