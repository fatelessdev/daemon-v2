import z from 'zod';

import { SettingsLevel } from '../../settings/enums';
import { McpServerStatus, McpServerType } from '../enums';

// MCP primitives
export const McpServerNameSchema = z.string();
export const McpServerTypeSchema = z.enum(['stdio', 'http', 'sse']);

// Server config field schemas (used by registry and add-server requests)
export const McpHttpServerConfigFieldsSchema = z.object({
  url: z.string().optional(),
});

export const McpStdioServerConfigFieldsSchema = z.object({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
});

// MCP server status (shared between LIST_MCP_SERVERS result and MCP_STATUS_CHANGED notification)
export const McpServerStatusInfoSchema = z.object({
  name: z.string(),
  /** Brand-correct label for registry servers; absent for custom servers */
  displayName: z.string().optional(),
  status: z.nativeEnum(McpServerStatus),
  source: z.nativeEnum(SettingsLevel),
  isManaged: z.boolean(),
  /** Read it with {@link canMemberToggleMcpServer}: an older daemon omits it. */
  memberCanToggle: z.boolean().optional(),
  blockedByPolicy: z.boolean().optional(),
  error: z.string().optional(),
  toolCount: z.number().optional(),
  serverType: z.nativeEnum(McpServerType),
  hasAuthTokens: z.boolean().optional(),
  requiresAuth: z.boolean().optional(),
  pendingAuthUrl: z.string().optional(),
  pendingAuthMessage: z.string().optional(),
  pendingAuthState: z.string().optional(),
});

/**
 * Whether the member can turn the server off or on. The daemon decides when it
 * sends `memberCanToggle`. A daemon that predates the field (a remote computer
 * on an older build) omits it, and the rule of that daemon then applies: every
 * server but an organization one can be toggled.
 */
export function canMemberToggleMcpServer(
  server: Pick<
    z.infer<typeof McpServerStatusInfoSchema>,
    'source' | 'memberCanToggle'
  >
): boolean {
  return server.memberCanToggle ?? server.source !== SettingsLevel.Org;
}

// MCP status summary (shared between LIST_MCP_SERVERS result and MCP_STATUS_CHANGED notification)
export const McpStatusSummarySchema = z.object({
  total: z.number(),
  connected: z.number(),
  connecting: z.number(),
  failed: z.number(),
  disabled: z.number().optional(),
  configError: z
    .object({
      path: z.string(),
      message: z.string(),
    })
    .optional(),
});

// MCP registry server entity
const McpRegistryServerBaseSchema = z.object({
  name: McpServerNameSchema,
  description: z.string(),
  type: McpServerTypeSchema,
});

export const McpRegistryServerSchema = McpRegistryServerBaseSchema.merge(
  McpHttpServerConfigFieldsSchema
)
  .merge(McpStdioServerConfigFieldsSchema)
  .extend({
    displayName: z.string().optional(),
    note: z.string().optional(),
    logoUrl: z.string().optional(),
    /** Shown as disabled; the daemon refuses to start it. An older daemon omits it. */
    blockedByPolicy: z.boolean().optional(),
  });

// MCP tool entity
export const McpToolInfoSchema = z.object({
  serverName: McpServerNameSchema,
  name: z.string(),
  description: z.string().optional(),
  isEnabled: z.boolean(),
  isReadOnly: z.boolean().optional(),
  inputSchema: z
    .object({
      type: z.string().optional(),
      properties: z.record(z.unknown()).optional(),
      required: z.array(z.string()).optional(),
    })
    .optional(),
});
