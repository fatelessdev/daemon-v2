import { normalizeServerName } from '@factory/utils/mcp';

import type { McpServerConfig, McpSettings } from '@factory/common/settings';

function createNullPrototypeRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function mergeMcp(
  higher: McpSettings | undefined,
  lower: McpSettings | undefined
): McpSettings | undefined {
  if (!higher && !lower) return undefined;
  if (!higher) return lower;
  if (!lower) return higher;

  const mergedServers = createNullPrototypeRecord<McpServerConfig>();
  // A lower alias of a higher name must go here: canonicalization keeps the
  // last-enumerated alias, and integer-like keys such as "123" enumerate
  // before "123-" whatever their insertion order.
  const higherNames = new Set(
    Object.keys(higher.mcpServers).map(normalizeServerName)
  );

  for (const [name, config] of Object.entries(lower.mcpServers)) {
    if (!higherNames.has(normalizeServerName(name))) {
      mergedServers[name] = config;
    }
  }

  for (const [name, config] of Object.entries(higher.mcpServers)) {
    mergedServers[name] = config;
  }

  return { mcpServers: mergedServers };
}
