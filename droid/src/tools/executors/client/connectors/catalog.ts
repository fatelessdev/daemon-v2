import { CONNECTOR_TOOL_NAME_SEPARATOR } from '@factory/common/api/connectors';

import { connectorOf } from '@/tools/executors/client/connectors/connector-name';
import { isConnectorRegistryToolId } from '@/tools/executors/client/connectors/connector-tool-registry';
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

/**
 * Canonical key for an MCP server tool, from the pair it was listed as. Its
 * provider id is no source for the pair: the allocator suffixes one of two
 * pairs that sanitize alike.
 */
function mcpCanonicalKey({
  serverName,
  toolName,
}: NonNullable<FactoryTool['mcpIdentity']>): string {
  return `${normalizeConnectorKey(serverName)}:${normalizeConnectorKey(toolName)}`;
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

  return tools.filter(
    ({ mcpIdentity }) =>
      !mcpIdentity || !connectorKeys.has(mcpCanonicalKey(mcpIdentity))
  );
}
