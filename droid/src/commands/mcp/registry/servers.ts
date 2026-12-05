import { BackendRoute } from '@factory/common/api/backend';
import { REGISTRY_SERVERS } from '@factory/common/settings';
import { normalizeServerName } from '@factory/utils/mcp';

import { BackendClient, readRequestIdentity } from '@/api/BackendClient';
import { McpRegistryCatalog } from '@/commands/mcp/registry/catalog';
import { MCP_REGISTRY_CATALOG_REQUEST_TIMEOUT_MS } from '@/commands/mcp/registry/constants';
import type {
  McpRegistryCatalogRequest,
  McpRegistryCatalogScope,
  McpRegistryListServer,
} from '@/commands/mcp/registry/types';
import { getRuntimeAuthConfig } from '@/environment';

/**
 * The Prem host, organization and user the catalog is asked for, or null
 * when there is no Prem to ask: an air-gapped install, or an organization
 * the hosted backend serves alone. Either keeps the bundled list.
 */
async function readMcpCatalogScope(): Promise<McpRegistryCatalogScope | null> {
  const config = getRuntimeAuthConfig();
  if (config.airgapEnabled) return null;
  const premBaseHost = await new BackendClient().resolvePremBaseHost();
  if (!premBaseHost) return null;
  const identity = await readRequestIdentity(config);
  return identity.organizationId
    ? {
        key: [
          premBaseHost,
          identity.organizationId,
          identity.userId ?? '',
        ].join(' '),
        identity,
      }
    : null;
}

function fetchMcpCatalog({
  scope,
  headers,
}: McpRegistryCatalogRequest): Promise<Response> {
  return new BackendClient().request({
    route: BackendRoute.McpCatalog,
    identity: scope.identity,
    init: {
      headers,
      signal: AbortSignal.timeout(MCP_REGISTRY_CATALOG_REQUEST_TIMEOUT_MS),
      throwOnHttpError: false,
    },
    requireCredentials: true,
  });
}

let catalog: McpRegistryCatalog | undefined;

function getCatalog(): McpRegistryCatalog {
  catalog ??= new McpRegistryCatalog({
    bundled: REGISTRY_SERVERS,
    readScope: readMcpCatalogScope,
    fetchCatalog: fetchMcpCatalog,
    now: Date.now,
  });
  return catalog;
}

/** Sorted by name; never waits on the network. */
export function getRegistryServers(): readonly McpRegistryListServer[] {
  return getCatalog().current();
}

/** For `useSyncExternalStore`; subscribing starts a refresh. */
export function subscribeRegistryServers(listener: () => void): () => void {
  return getCatalog().subscribe(listener);
}

/** Whether `getRegistryServers()` is a Prem catalog, not the bundled list. */
export function isRegistryServedByPrem(): boolean {
  return getCatalog().servedByPrem();
}

/** Waits for one bounded refresh, then answers with the list. */
export function loadRegistryServers(): Promise<
  readonly McpRegistryListServer[]
> {
  return getCatalog().load();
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
