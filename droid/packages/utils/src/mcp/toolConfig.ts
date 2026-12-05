import { MCP_TOOL_NAME_SEPARATOR } from '@factory/droid-sdk-core/protocol/tools';

import type { McpServerConfig } from '@factory/common/settings';

export function isMcpToolAllowedByConfig(
  serverName: string,
  toolName: string,
  config?: McpServerConfig
): boolean {
  const llmToolName = `${serverName}${MCP_TOOL_NAME_SEPARATOR}${toolName}`;
  const isToolMatch = (configuredToolName: string) =>
    configuredToolName === toolName || configuredToolName === llmToolName;

  if (
    config?.enabledTools != null &&
    config.enabledTools.length > 0 &&
    !config.enabledTools.some(isToolMatch)
  ) {
    return false;
  }

  return !(config?.disabledTools ?? []).some(isToolMatch);
}
