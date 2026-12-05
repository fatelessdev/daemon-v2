import {
  SdkError,
  SdkErrorCode,
  type Client,
  type jsonSchemaValidator,
  type Tool,
} from '@modelcontextprotocol/client';
import { ToolSchema } from '@modelcontextprotocol/core';
import { ZodError } from 'zod';

import { logWarn } from '@factory/logging';

import { createMcpOutputSchemaValidator } from '@/mcp/clients/shared';
import { McpPersistedCacheScope, McpToolListRejection } from '@/mcp/enums';
import { McpInvalidToolListError } from '@/mcp/errors';
import { LenientListToolsResultSchema } from '@/mcp/schema';
import type {
  McpDeadlineRequestOptions,
  McpCatalogFreshness,
  McpToolList,
  SkippedMcpTool,
} from '@/mcp/types';
import { withMcpRequestDeadline } from '@/mcp/utils';

// The MCP spec's own ceiling for tool-name length, so legitimate names are
// never truncated in logs.
const MAX_LOGGED_TOOL_NAME_LENGTH = 128;

// The strict listing rejects the whole response when one tool violates the
// spec (e.g. `inputSchema.type` not "object"): the SDK reports it as an
// invalid result, and a zod failure is matched by name too because the SDK
// may resolve its own zod instance (v4 core errors are named `$ZodError`).
function isToolListValidationError(error: unknown): boolean {
  return (
    (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult) ||
    error instanceof ZodError ||
    (error instanceof Error && error.name.endsWith('ZodError'))
  );
}

function toolListRejectionFor(
  error: unknown
): McpToolListRejection | undefined {
  if (
    error instanceof SdkError &&
    error.code === SdkErrorCode.UnsupportedResultType
  ) {
    return McpToolListRejection.UnsupportedResultType;
  }
  if (!isToolListValidationError(error)) {
    return undefined;
  }
  const violation =
    error instanceof SdkError &&
    typeof error.data === 'object' &&
    error.data !== null
      ? Reflect.get(error.data, 'violation')
      : undefined;
  return violation === 'missing-resultType'
    ? McpToolListRejection.MissingResultType
    : McpToolListRejection.InvalidResult;
}

function outputSchemaCompiles(tool: Tool, validator: jsonSchemaValidator) {
  if (!tool.outputSchema) {
    return true;
  }
  try {
    validator.getValidator(tool.outputSchema);
    return true;
  } catch {
    return false;
  }
}

function withoutOutputSchema(tool: Tool): Tool {
  const { outputSchema: _omitted, ...rest } = tool;
  return rest;
}

function callDefinitionsFor(
  client: Client,
  tools: Tool[]
): Pick<McpToolList, 'callDefinitions' | 'uncompilableOutputSchemas'> {
  const era = client.getProtocolEra();
  const validator = createMcpOutputSchemaValidator(() => era);
  const callDefinitions = new Map<string, Tool>();
  const uncompilableOutputSchemas: string[] = [];
  for (const tool of tools) {
    const compiles = outputSchemaCompiles(tool, validator);
    if (!compiles) {
      uncompilableOutputSchemas.push(tool.name);
    }
    callDefinitions.set(tool.name, compiles ? tool : withoutOutputSchema(tool));
  }
  return { callDefinitions, uncompilableOutputSchemas };
}

/**
 * Moves 2025 tools whose `outputSchema` is not an object schema into
 * `skipped`. The strict 2025 listing rejects such a tool, but the lenient
 * fallback validates each tool with the 2026-07-28 tool schema, which allows
 * any output schema, while a 2025 call result's `structuredContent` must be
 * an object, so such a tool would fail every call after the server had
 * already run it.
 */
function skipNonObjectOutputSchemas(
  tools: Tool[],
  skipped: SkippedMcpTool[]
): Tool[] {
  return tools.filter((tool) => {
    if (!tool.outputSchema || tool.outputSchema.type === 'object') {
      return true;
    }
    skipped.push({
      name: tool.name.slice(0, MAX_LOGGED_TOOL_NAME_LENGTH),
      issuePaths: 'outputSchema.type',
    });
    return false;
  });
}

/**
 * Lists one page of a 2025 server's tools. When one tool violates the spec,
 * the page is requested again with a lenient schema and its tools are
 * validated one by one, so valid tools stay usable instead of failing the
 * whole server.
 */
async function requestLegacyToolListPage(
  client: Client,
  serverName: string,
  request: McpDeadlineRequestOptions,
  cursor: string | undefined
): Promise<{
  tools: Tool[];
  skipped?: SkippedMcpTool[];
  nextCursor?: string;
}> {
  const listRequest =
    cursor === undefined
      ? { method: 'tools/list' as const }
      : { method: 'tools/list' as const, params: { cursor } };
  try {
    const result = await client.request(listRequest, request);
    return { tools: result.tools, nextCursor: result.nextCursor };
  } catch (error) {
    if (!isToolListValidationError(error)) {
      throw error;
    }
  }

  let raw: { tools: unknown[]; nextCursor?: string | null };
  try {
    raw = await client.request(
      listRequest,
      LenientListToolsResultSchema,
      request
    );
  } catch (error) {
    const rejection = toolListRejectionFor(error);
    throw rejection
      ? new McpInvalidToolListError(
          serverName,
          rejection,
          error instanceof SdkError ? error.code : undefined
        )
      : error;
  }
  const tools: Tool[] = [];
  const skipped: SkippedMcpTool[] = [];
  for (const candidate of raw.tools) {
    const parsed = ToolSchema.safeParse(candidate);
    if (parsed.success) {
      tools.push(parsed.data);
      continue;
    }
    skipped.push({
      name:
        typeof candidate === 'object' &&
        candidate !== null &&
        'name' in candidate &&
        typeof candidate.name === 'string'
          ? candidate.name.slice(0, MAX_LOGGED_TOOL_NAME_LENGTH)
          : '<unnamed>',
      issuePaths: parsed.error.issues
        .slice(0, 5)
        .map((issue) => issue.path.map(String).join('.'))
        .join(', '),
    });
  }
  return {
    tools: skipNonObjectOutputSchemas(tools, skipped),
    skipped,
    nextCursor: raw.nextCursor ?? undefined,
  };
}

/**
 * Lists every page of a 2025 server's tools, following `nextCursor` until
 * the server stops returning one. A cursor the server already returned ends
 * the walk, so a server that repeats its last page cannot loop forever; the
 * caller's deadline bounds a server that keeps minting new cursors.
 */
async function requestLegacyToolList(
  client: Client,
  serverName: string,
  request: McpDeadlineRequestOptions
): Promise<{ tools: Tool[]; skipped?: SkippedMcpTool[] }> {
  const tools: Tool[] = [];
  const skipped: SkippedMcpTool[] = [];
  let anyPageLenient = false;
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await requestLegacyToolListPage(
      client,
      serverName,
      request,
      cursor
    );
    tools.push(...page.tools);
    if (page.skipped) {
      anyPageLenient = true;
      skipped.push(...page.skipped);
    }
    if (cursor !== undefined) {
      seenCursors.add(cursor);
    }
    // Some servers mark the last page with an empty cursor; sending it back
    // can fail as an invalid cursor or repeat the first page.
    const nextCursor = page.nextCursor === '' ? undefined : page.nextCursor;
    if (nextCursor !== undefined && seenCursors.has(nextCursor)) {
      // The cursor is opaque server data, so only its repetition is logged.
      logWarn('[McpToolList] MCP server repeated a tools/list cursor', {
        name: serverName,
        count: seenCursors.size + 1,
      });
      break;
    }
    cursor = nextCursor;
  } while (cursor !== undefined);
  return anyPageLenient ? { tools, skipped } : { tools };
}

/**
 * Lists a 2026-07-28 server's tools through the SDK, which vets
 * `x-mcp-header` declarations. Our own cache decides when to list, and its
 * definitions are what every call validates and mirrors headers from, so the
 * SDK neither serves nor stores the list: two overlapping listings could
 * otherwise leave the SDK holding the older one. One deadline spans every
 * page.
 *
 * The SDK validates the response before any caller schema sees it, so there
 * is no lenient fallback: a malformed listing fails with a clear error.
 */
async function requestModernToolList(
  client: Client,
  serverName: string,
  timeoutMs: number
): Promise<{ tools: Tool[]; freshness: McpCatalogFreshness }> {
  try {
    let freshness: McpCatalogFreshness = {
      cacheable: false,
      cacheScope: McpPersistedCacheScope.Private,
      receivedAt: Date.now(),
      ttlMs: 0,
      expiresAtMonotonicMs: performance.now(),
    };
    const result = await withMcpRequestDeadline({ timeoutMs }, (request) =>
      client.listTools(undefined, {
        cacheMode: 'bypass',
        ...request,
        onCacheMetadata: (metadata) => {
          freshness = {
            ...metadata,
            receivedAt: Date.now(),
            ttlMs: Math.max(
              0,
              Math.floor(metadata.expiresAtMonotonicMs - performance.now())
            ),
          };
        },
      })
    );
    return { tools: result.tools, freshness };
  } catch (error) {
    // The SDK rejects the whole listing, so none of the server's tools are
    // available until the server is fixed.
    const rejection = toolListRejectionFor(error);
    throw rejection
      ? new McpInvalidToolListError(
          serverName,
          rejection,
          error instanceof SdkError ? error.code : undefined
        )
      : error;
  }
}

/**
 * Lists a connected server's tools the way every Droid caller does, so the
 * hub and the catalog prewarm agree on what a server offers. On a 2025
 * connection one deadline spans the strict listing and the lenient
 * re-request, so a server that hangs both cannot stack two timeout windows.
 *
 * A tool whose `outputSchema` cannot compile (e.g. an unresolvable `$ref`)
 * stays callable with its output unvalidated, as it was before output
 * validation moved to call time.
 */
export async function requestMcpToolList(
  client: Client,
  { serverName, timeoutMs }: { serverName: string; timeoutMs: number }
): Promise<McpToolList> {
  if (client.getProtocolEra() === 'modern') {
    const { tools, freshness } = await requestModernToolList(
      client,
      serverName,
      timeoutMs
    );
    if (new Set(tools.map((tool) => tool.name)).size !== tools.length) {
      throw new McpInvalidToolListError(
        serverName,
        McpToolListRejection.InvalidResult
      );
    }
    return { client, tools, freshness, ...callDefinitionsFor(client, tools) };
  }

  const legacy = await withMcpRequestDeadline({ timeoutMs }, (request) =>
    requestLegacyToolList(client, serverName, request)
  );
  return {
    client,
    tools: legacy.tools,
    ...callDefinitionsFor(client, legacy.tools),
    ...(legacy.skipped ? { skipped: legacy.skipped } : {}),
  };
}
