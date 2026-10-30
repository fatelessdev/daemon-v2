/**
 * Aliases let a connector cover an MCP server whose name does not literally
 * equal the connector slug (e.g. an Atlassian-backed server overlaps the
 * "jira" connector). A connector with no entry here still matches on its own
 * normalized key.
 */
const CONNECTOR_ALIASES: Record<string, string[]> = {
  bitbucket: ['bitbucket'],
  confluence: ['confluence', 'atlassian'],
  figma: ['figma'],
  github: ['github', 'gh'],
  gitlab: ['gitlab'],
  googledrive: ['googledrive', 'gdrive'],
  jira: ['jira', 'atlassian'],
  linear: ['linear'],
  notion: ['notion'],
  slack: ['slack'],
};

export function normalizeConnectorKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Aliases for the connector-drops-MCP dedup in
 * filterMcpToolsCoveredByConnectors. Deliberately excludes self-hosted /
 * enterprise instance variants (e.g. GHES, self-hosted GitLab) so a cloud
 * connector never drops an MCP tool that targets a different tenant.
 */
export function connectorDedupAliases(connectorKey: string): Set<string> {
  const normalized = normalizeConnectorKey(connectorKey);
  return new Set([normalized, ...(CONNECTOR_ALIASES[normalized] ?? [])]);
}
