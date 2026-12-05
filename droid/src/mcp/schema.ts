import { z } from 'zod';

import {
  MCP_CATALOG_VERSION,
  MCP_PROTOCOL_ERA_STORE_VERSION,
} from '@/mcp/constants';
import { MCPNotificationMethods, McpPersistedCacheScope } from '@/mcp/enums';

import type { Tool } from '@modelcontextprotocol/client';

const McpToolSchema = z.custom<Tool>();

/** A persisted tool catalog; `tools` are validated as MCP tools separately. */
export const PersistedMcpCatalogSchema = z.object({
  version: z.literal(MCP_CATALOG_VERSION),
  serverName: z.string(),
  digest: z.string(),
  tools: z.array(z.unknown()),
  savedAt: z.number(),
  // A string, so an era this release does not know is told apart from a
  // record written before the field existed.
  protocolEra: z.string().optional(),
  freshness: z
    .object({
      cacheable: z.boolean(),
      cacheScope: z
        .nativeEnum(McpPersistedCacheScope)
        .optional()
        .catch(undefined),
      receivedAt: z.number(),
      ttlMs: z.number(),
    })
    .optional()
    .catch(undefined),
});

/** One server's persisted legacy verdict: the epoch ms a probe observed it. */
export const PersistedMcpLegacyVerdictSchema = z.object({
  version: z.literal(MCP_PROTOCOL_ERA_STORE_VERSION),
  checkedAt: z.number().int().nonnegative(),
});

/**
 * A `tools/list` result whose tools are validated one by one, so a single
 * non-conforming tool does not discard the whole listing.
 */
export const LenientListToolsResultSchema = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().nullish(),
});

const IconSchema = z.object({
  src: z.string(),
  mimeType: z.string().optional(),
  sizes: z.array(z.string()).optional(),
  theme: z.enum(['light', 'dark']).optional(),
});

const McpResourceSchema = z.object({
  server: z.string(),
  uri: z.string(),
  name: z.string(),
  title: z.string().optional(),
  mimeType: z.string().optional(),
  description: z.string().optional(),
  icons: z.array(IconSchema).optional(),
  content: z.string(),
});

const ResourceUpsertSchema = z.object({
  type: z.literal('upsert'),
  resource: McpResourceSchema,
});

const ResourceDeleteSchema = z.object({
  type: z.literal('delete'),
  resource: z.object({
    server: z.string(),
    uri: z.string(),
    name: z.string(),
  }),
});

const ResourceChangeSchema = z.discriminatedUnion('type', [
  ResourceUpsertSchema,
  ResourceDeleteSchema,
]);

const ResourceChangeServerNotificationSchema = z.object({
  method: z.literal(MCPNotificationMethods.ResourceChange),
  params: ResourceChangeSchema,
});

const ToolsChangeServerNotificationSchema = z.object({
  method: z.literal(MCPNotificationMethods.ToolsChange),
  params: z.object({
    tools: z.array(McpToolSchema),
  }),
});

// eslint-disable-next-line unused-imports/no-unused-vars
const MCPServerNotificationSchema = z.discriminatedUnion('method', [
  ResourceChangeServerNotificationSchema,
  ToolsChangeServerNotificationSchema,
]);

export type McpTool = z.infer<typeof McpToolSchema>;
export type ResourceChange = z.infer<typeof ResourceChangeSchema>;
export type MCPServerNotification = z.infer<typeof MCPServerNotificationSchema>;
