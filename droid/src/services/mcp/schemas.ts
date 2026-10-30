import { z } from 'zod';

import { PLUGIN_MCP_SERVER_NAMES_CACHE_VERSION } from '@/services/mcp/constants';

/**
 * The startup projection of an mcp.json file: only server names and their
 * disabled flags, tolerant of every other field. The canonical
 * `McpConfigSchema` in `@factory/common/settings` is deliberately not used
 * here: importing it puts the whole settings schema module on the pre-render
 * graph, and it rejects a file without `mcpServers`, which presence treats as
 * a valid empty config.
 */
export const StartupMcpConfigSchema = z.object({
  mcpServers: z
    .record(
      z.string(),
      z.object({ disabled: z.boolean().optional() }).passthrough()
    )
    .optional(),
});

/**
 * Plugin MCP servers only exist after plugin settings resolve, which is too
 * late for the first frame. McpService records the enabled plugin server names
 * per project and plugin layer once it has them, and the next launch's probe
 * counts them. Size limits are enforced when writing, not here.
 */
export const PluginMcpServerNamesCacheSchema = z.object({
  version: z.literal(PLUGIN_MCP_SERVER_NAMES_CACHE_VERSION),
  root: z.string(),
  org: z.array(z.string()),
  project: z.array(z.string()),
  user: z.array(z.string()),
});
export type PluginMcpServerNamesCache = z.infer<
  typeof PluginMcpServerNamesCacheSchema
>;
