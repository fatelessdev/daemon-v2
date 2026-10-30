import { connectorOf } from '@/tools/executors/client/connectors/connector-name';
import { isConnectorRegistryToolId } from '@/tools/executors/client/connectors/connector-tool-registry';
import {
  CONNECTOR_TOOL_NAME_SEPARATOR,
  MCP_TOOL_NAME_SEPARATOR,
} from '@/tools/executors/client/connectors/constants';
import {
  connectorDedupAliases,
  normalizeConnectorKey,
} from '@/tools/executors/client/connectors/mcp-overlap';

import type { FactoryTool } from '@factory/droid-core/tools/types';

/**
 * Alias-aware canonical keys (`<serviceAlias>:<capability>`) for a connector
 * tool name. Multiple keys are returned so an MCP server that covers the
 * connector under any alias (e.g. an Atlassian server covering "jira") matches.
 * Uses the dedup alias set (no instance-divergent variants) so a cloud
 * connector never drops a self-hosted / enterprise MCP twin.
 */
function connectorCanonicalKeys(toolName: string): string[] {
  const slug = connectorOf(toolName, toolName);
  const separatorIndex = toolName.indexOf(CONNECTOR_TOOL_NAME_SEPARATOR);
  const capability =
    separatorIndex > 0
      ? toolName.slice(separatorIndex + CONNECTOR_TOOL_NAME_SEPARATOR.length)
      : toolName;
  const normalizedCapability = normalizeConnectorKey(capability);
  return [...connectorDedupAliases(slug)].map(
    (alias) => `${alias}:${normalizedCapability}`
  );
}

/** Canonical key for an MCP tool name (`server___capability`), or null if not MCP-shaped. */
function mcpCanonicalKey(toolName: string): string | null {
  const separatorIndex = toolName.indexOf(MCP_TOOL_NAME_SEPARATOR);
  if (separatorIndex <= 0) {
    return null;
  }
  const server = toolName.slice(0, separatorIndex);
  const capability = toolName.slice(
    separatorIndex + MCP_TOOL_NAME_SEPARATOR.length
  );
  return `${normalizeConnectorKey(server)}:${normalizeConnectorKey(capability)}`;
}

function toolNameOf(tool: FactoryTool): string {
  return tool.llmId || tool.id;
}

/**
 * Drop MCP registry tools that a connected connector tool already covers, so
 * each logical service+capability appears exactly once with **connector
 * priority** (the connector tool wins). Both connector and MCP tools are now
 * registry-backed `FactoryTool`s, so this dedup runs over the registry tool
 * list during tool-catalog assembly rather than over LLM descriptors. Core
 * tools and MCP/connector-only tools are preserved.
 */
export function filterMcpToolsCoveredByConnectors(
  tools: FactoryTool[]
): FactoryTool[] {
  const connectorKeys = new Set<string>();
  for (const tool of tools) {
    if (!isConnectorRegistryToolId(tool.id)) {
      continue;
    }
    for (const key of connectorCanonicalKeys(toolNameOf(tool))) {
      connectorKeys.add(key);
    }
  }

  if (connectorKeys.size === 0) {
    return tools;
  }

  return tools.filter((tool) => {
    if (!tool.isMcpTool) {
      return true;
    }
    const key = mcpCanonicalKey(toolNameOf(tool));
    return key === null || !connectorKeys.has(key);
  });
}
