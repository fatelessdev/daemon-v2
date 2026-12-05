export const MCP_API_ROUTES = {
  toolInvocations: '/api/mcp/tools/invocations',
} as const;

/**
 * How an MCP tool call that reached its server ended. `cancelled` is a call
 * the user aborted while it was in flight, which the server may still have
 * completed.
 */
export const MCP_TOOL_INVOCATION_OUTCOME = {
  Success: 'success',
  Error: 'error',
  Cancelled: 'cancelled',
} as const;

/**
 * Bounds the names an MCP invocation record carries into the audit log.
 * Server names come from user configuration and tool names from the server,
 * so neither has a natural limit.
 */
export const MCP_SERVER_NAME_MAX_LENGTH = 256;
export const MCP_TOOL_NAME_MAX_LENGTH = 256;
