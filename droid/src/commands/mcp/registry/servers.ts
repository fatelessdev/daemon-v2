import { REGISTRY_SERVERS } from '@factory/common/settings';
import { normalizeServerName } from '@factory/utils/mcp';

import type { RegistryServer } from '@factory/common/settings';

export function getRegistryServers(): RegistryServer[] {
  return [...REGISTRY_SERVERS].sort((a, b) => a.name.localeCompare(b.name));
}

const REGISTRY_DISPLAY_NAMES = new Map(
  REGISTRY_SERVERS.map((server) => [
    normalizeServerName(server.name),
    server.displayName,
  ])
);

export function getRegistryDisplayName(serverName: string): string | undefined {
  return REGISTRY_DISPLAY_NAMES.get(normalizeServerName(serverName));
}
