import { MCP_TOOL_NAME_SEPARATOR } from '@factory/droid-sdk-core/protocol/tools';

/** Separates `connector__tool` and legacy `serverName__toolName` names. */
const DOUBLE_SEPARATOR = '__';

/**
 * Parse a connector tool name into its connector slug and tool name.
 * Connector tools use `connector__tool`; MCP tools use `server___tool`.
 */
export function parseConnectorToolName(
  connectorToolName: string
): { connectorSlug: string; toolName: string } | null {
  if (connectorToolName.includes(MCP_TOOL_NAME_SEPARATOR)) {
    return null;
  }

  const separatorIndex = connectorToolName.indexOf(DOUBLE_SEPARATOR);
  if (separatorIndex <= 0) {
    return null;
  }

  const parsedToolName = connectorToolName.slice(
    separatorIndex + DOUBLE_SEPARATOR.length
  );
  if (parsedToolName.length === 0) {
    return null;
  }

  return {
    connectorSlug: connectorToolName.slice(0, separatorIndex),
    toolName: parsedToolName,
  };
}

/**
 * Parse an MCP tool name into server name and tool name.
 * MCP tool names use the format `serverName___toolName`.
 * Legacy payloads may use `serverName__toolName`.
 * Returns null if the tool name is not an MCP tool.
 */
export function parseMcpToolName(
  toolName: string
): { serverName: string; toolName: string } | null {
  const tripleSeparatorIndex = toolName.indexOf(MCP_TOOL_NAME_SEPARATOR);
  if (tripleSeparatorIndex > 0) {
    const parsedToolName = toolName.slice(
      tripleSeparatorIndex + MCP_TOOL_NAME_SEPARATOR.length
    );
    if (parsedToolName.length === 0) return null;
    return {
      serverName: toolName.slice(0, tripleSeparatorIndex),
      toolName: parsedToolName,
    };
  }

  const doubleSeparatorIndex = toolName.indexOf(DOUBLE_SEPARATOR);
  if (doubleSeparatorIndex <= 0) return null;

  // Avoid matching names where the separator is actually part of a 3+ underscore run.
  if (toolName[doubleSeparatorIndex + DOUBLE_SEPARATOR.length] === '_') {
    return null;
  }

  const parsedToolName = toolName.slice(
    doubleSeparatorIndex + DOUBLE_SEPARATOR.length
  );
  if (parsedToolName.length === 0) return null;

  return {
    serverName: toolName.slice(0, doubleSeparatorIndex),
    toolName: parsedToolName,
  };
}

/** Whether a tool call belongs to a connector or an MCP server. */
export function isConnectorOrMcpToolName(toolName: string): boolean {
  return (
    parseConnectorToolName(toolName) !== null ||
    parseMcpToolName(toolName) !== null
  );
}
