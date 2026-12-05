import { z } from 'zod';

/**
 * The `auth/status` extension takes no parameters, so a client may send no
 * body at all.
 */
export const AuthStatusRequestSchema = z.object({}).default({});

/**
 * `session/set_model` predates the model config option, which replaced it; an
 * older editor still sends it with the session and the model it picked.
 */
export const SetSessionModelRequestSchema = z.object({
  sessionId: z.string(),
  modelId: z.string(),
});

export type SetSessionModelRequest = z.infer<
  typeof SetSessionModelRequestSchema
>;

// Zed's display-only terminal and subagent extensions are not part of the
// ACP spec. The factory key names the MCP server or connected app that
// provides a tool call.
export const SessionUpdateMetadataSchema = z
  .object({
    factory: z
      .object({
        source: z.enum(['mcp', 'connector']),
        server: z.string(),
        tool: z.string(),
      })
      .strict()
      .optional(),
    subagent_session_info: z
      .object({
        session_id: z.string(),
        message_start_index: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    terminal_info: z
      .object({ terminal_id: z.string(), cwd: z.string().optional() })
      .strict()
      .optional(),
    terminal_output: z
      .object({ terminal_id: z.string(), data: z.string() })
      .strict()
      .optional(),
    terminal_exit: z
      .object({
        terminal_id: z.string(),
        exit_code: z.number().int().optional(),
        signal: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
