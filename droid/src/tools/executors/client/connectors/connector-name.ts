import { createHash } from 'node:crypto';

import { MCP_TOOL_NAME_SEPARATOR } from '@factory/droid-sdk-core/protocol/tools';

const UNGROUPED_CONNECTOR = 'other';

/**
 * Order-independent identity of a set of connector registry tool ids: sha256
 * hex over the sorted ids. Carried on the per-session catalog visibility
 * record so telemetry readers can compare visible catalogs without the ids
 * themselves leaving the client.
 */
export function connectorCatalogDigest(toolIds: readonly string[]): string {
  return createHash('sha256')
    .update([...toolIds].sort().join('\n'))
    .digest('hex');
}

/**
 * Connector slug from a fully-qualified connector tool name
 * ("github__list_pull_requests" -> "github"). Returns `fallback` when the name
 * has no "__" separator; callers pass an explicit fallback so the no-separator
 * case is a single intentional decision rather than divergent per-copy behavior.
 */
export function connectorOf(
  toolName: string,
  fallback: string = UNGROUPED_CONNECTOR
): string {
  const separatorIndex = toolName.indexOf('__');
  return separatorIndex > 0 ? toolName.slice(0, separatorIndex) : fallback;
}

/**
 * Parse a connector-shaped tool name ("app__capability", single "__"
 * separator) into its app slug and capability, or `null` when the name is not
 * connector-shaped — no separator, or any name containing "___". A "___"
 * anywhere marks the MCP "server___tool" namespace (the server segment itself
 * may contain "__", e.g. a literal `my__server` config key or provider
 * sanitization mapping adjacent invalid chars to `_`), and the connector tool
 * registry never admits a connector name containing "___" (see
 * reconcileConnectorTools), so rejecting them cannot drop a real connector
 * tool. Every display surface
 * (headers, display names, reminder source tags, confirmation buckets) shares
 * this one parser so the connector name shape cannot drift between them.
 */
export function parseConnectorToolName(
  toolName: string
): { app: string; capability: string } | null {
  if (toolName.includes(MCP_TOOL_NAME_SEPARATOR)) {
    return null;
  }
  const separatorIndex = toolName.indexOf('__');
  if (separatorIndex <= 0) {
    return null;
  }
  const capability = toolName.slice(separatorIndex + 2);
  if (capability.length === 0) {
    return null;
  }
  return { app: toolName.slice(0, separatorIndex), capability };
}

/** "github__list_pull_requests" -> "github / list pull requests" */
export function friendlyToolName(toolName: string): string {
  if (!toolName) {
    return '';
  }
  const separatorIndex = toolName.indexOf('__');
  if (separatorIndex <= 0) {
    return toolName.replace(/_/g, ' ');
  }
  const connector = toolName.slice(0, separatorIndex);
  const tool = toolName.slice(separatorIndex + 2).replace(/_/g, ' ');
  return `${connector} / ${tool}`;
}
