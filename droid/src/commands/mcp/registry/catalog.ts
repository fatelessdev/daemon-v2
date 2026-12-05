import {
  MCP_CATALOG_MAX_AGE_SECONDS,
  McpCatalogListResponseSchema,
} from '@factory/common/api/mcp-catalog';
import { logInfo, logWarn } from '@factory/logging';
import { McpSettingsManager } from '@factory/runtime/settings';
import { assertNever } from '@factory/utils/errors';
import { getErrorKind } from '@factory/utils/errors/errorCode';
import { normalizeServerName } from '@factory/utils/mcp';

import { MCP_REGISTRY_CATALOG_RETRY_MS } from '@/commands/mcp/registry/constants';
import type {
  McpRegistryCatalogFetchOutcome,
  McpRegistryCatalogOptions,
  McpRegistryCatalogScope,
  McpRegistryCatalogSnapshot,
  McpRegistryListServer,
} from '@/commands/mcp/registry/types';

import type {
  McpCatalogEntry,
  McpCatalogListResponse,
} from '@factory/common/api/mcp-catalog';
import type { McpPolicy, RegistryServer } from '@factory/common/settings';

/**
 * The client owns freshness: Prem's `Cache-Control` tells browsers to
 * revalidate, and the CLI keeps a catalog this long before it asks again.
 */
const MAX_AGE_MS = MCP_CATALOG_MAX_AGE_SECONDS * 1_000;

/** Only to count the entries a reply carried before unreadable ones were skipped. */
function countRawEntries(body: unknown): number | null {
  if (typeof body !== 'object' || body === null || !('entries' in body)) {
    return null;
  }
  return Array.isArray(body.entries) ? body.entries.length : null;
}

/** Names the add path treats as the same server share a key. */
export function registryNameKey(name: string): string {
  return normalizeServerName(name).toLowerCase();
}

function sortServers<T extends RegistryServer>(servers: readonly T[]): T[] {
  return servers.toSorted((left, right) => left.name.localeCompare(right.name));
}

/**
 * The server an entry adds, as the compiled registry has it, or null when
 * its URL is not https.
 */
function toRegistryServer(
  entry: McpCatalogEntry
): McpRegistryListServer | null {
  if (URL.parse(entry.url)?.protocol !== 'https:') return null;
  return {
    name: entry.name,
    displayName: entry.displayName,
    description: entry.description,
    ...(entry.note && { note: entry.note }),
    type: entry.type,
    url: entry.url,
    categories: entry.categories,
    ...(entry.publisher && { publisher: entry.publisher }),
    ...(entry.docsUrl && { docsUrl: entry.docsUrl }),
    ...(entry.featuredRank && { featuredRank: entry.featuredRank }),
  };
}

function toRegistryServers(
  entries: readonly McpCatalogEntry[]
): McpRegistryListServer[] {
  return entries.flatMap((entry) => {
    const server = toRegistryServer(entry);
    return server ? [server] : [];
  });
}

/**
 * The servers with `blockedByPolicy` set when the member's MCP policy blocks
 * them, allowed servers first. Prem serves one catalog to every member, so
 * this policy is the only source of the mark. Members see a blocked server,
 * but adding or starting it is refused.
 */
export function markRegistryServersByPolicy(
  servers: readonly McpRegistryListServer[],
  policy: McpPolicy | undefined
): McpRegistryListServer[] {
  return servers
    .map((server) =>
      McpSettingsManager.isServerAllowedByPolicy(server, policy)
        ? server
        : { ...server, blockedByPolicy: true }
    )
    .toSorted(
      (left, right) =>
        Number(Boolean(left.blockedByPolicy)) -
        Number(Boolean(right.blockedByPolicy))
    );
}

async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

async function readCatalog(
  response: Response
): Promise<McpCatalogListResponse | null> {
  if (!response.ok) {
    await discardBody(response);
    logInfo('[McpCatalog] Catalog request refused', {
      statusCode: response.status,
    });
    return null;
  }
  try {
    const body: unknown = await response.json();
    const parsed = McpCatalogListResponseSchema.safeParse(body);
    if (parsed.success) {
      const totalCount = countRawEntries(body) ?? parsed.data.entries.length;
      const skippedCount = totalCount - parsed.data.entries.length;
      if (skippedCount > 0) {
        logWarn('[McpCatalog] Skipped catalog entries it could not read', {
          skippedCount,
          totalCount,
        });
      }
      return parsed.data;
    }
  } catch {
    // Not JSON: the same as a reply that is not a catalog.
  }
  logInfo('[McpCatalog] Catalog reply could not be read', {
    statusCode: response.status,
  });
  return null;
}

/**
 * The MCP registry servers to offer: the remote servers of the catalog Prem
 * serves plus the bundled local servers, otherwise the bundled list. A Prem
 * entry replaces a bundled local server of the same name. The catalog lives
 * in memory only, for the Prem host, organization and user it was asked
 * for; a new process starts from the bundled list. A refresh revalidates
 * the catalog with its ETag once its max-age passes, and keeps the last
 * catalog Prem served while Prem fails. A 404 means the catalog is off for
 * the organization, so the bundled list comes back.
 */
export class McpRegistryCatalog {
  private readonly bundled: readonly RegistryServer[];

  /** Prem serves remote servers only, so these stay next to its catalog. */
  private readonly bundledLocal: readonly RegistryServer[];

  private servers: readonly McpRegistryListServer[];

  private snapshot: McpRegistryCatalogSnapshot | null = null;

  private scope: string | null = null;

  private retryAt = 0;

  private refreshing: Promise<void> | null = null;

  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: McpRegistryCatalogOptions) {
    this.bundled = sortServers(options.bundled);
    this.bundledLocal = this.bundled.filter(
      (server) => server.type === 'stdio'
    );
    this.servers = this.bundled;
  }

  /** Stable until the list changes, for `useSyncExternalStore`. */
  readonly current = (): readonly McpRegistryListServer[] => this.servers;

  /**
   * True while the list comes from a Prem catalog (the `mcp_cloud` gate was on
   * when it was served); false for the bundled list. Changes only together
   * with `current()`, so the same subscription covers it.
   */
  readonly servedByPrem = (): boolean => this.snapshot !== null;

  /** Also starts a refresh, so a view that shows the list keeps it current. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    void this.refresh();
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** One refresh at a time; a second caller shares the running one. */
  refresh(): Promise<void> {
    this.refreshing ??= this.revalidate().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /**
   * The list after a refresh. The request has its own timeout, and a failed
   * or timed-out refresh leaves the list it had.
   */
  async load(): Promise<readonly McpRegistryListServer[]> {
    await this.refresh();
    return this.servers;
  }

  private async readScope(): Promise<McpRegistryCatalogScope | null> {
    try {
      return await this.options.readScope();
    } catch (error) {
      logWarn('[McpCatalog] Failed to read whom to ask for the catalog', {
        errorName: getErrorKind(error),
      });
      return null;
    }
  }

  private async revalidate(): Promise<void> {
    const scope = await this.readScope();
    if (!scope) {
      this.scope = null;
      this.adopt(null);
      return;
    }
    if (scope.key !== this.scope) {
      this.scope = scope.key;
      this.retryAt = 0;
      this.adopt(null);
    }
    const now = this.options.now();
    if (now < this.retryAt) return;
    if (this.snapshot && now < this.snapshot.expiresAt) return;

    const outcome = await this.fetchCatalog(scope, now).catch(
      (error: unknown): McpRegistryCatalogFetchOutcome => {
        logInfo('[McpCatalog] Catalog request did not reach Prem', {
          errorName: getErrorKind(error),
        });
        return { kind: 'failed' };
      }
    );
    if (outcome.kind !== 'failed') {
      // The answer is for the scope the refresh started with; after a switch
      // the next refresh asks for the new one.
      const current = await this.readScope();
      if (current?.key !== scope.key) return;
    }
    switch (outcome.kind) {
      case 'replaced':
        this.adopt(outcome.snapshot);
        return;
      case 'unchanged':
        if (this.snapshot) {
          this.snapshot = { ...this.snapshot, expiresAt: outcome.expiresAt };
        }
        return;
      case 'unavailable':
        this.adopt(null);
        this.retryAt = outcome.retryAt;
        return;
      case 'failed':
        this.retryAt = now + MCP_REGISTRY_CATALOG_RETRY_MS;
        return;
      default:
        assertNever(outcome);
    }
  }

  private async fetchCatalog(
    scope: McpRegistryCatalogScope,
    now: number
  ): Promise<McpRegistryCatalogFetchOutcome> {
    const etag = this.snapshot?.etag;
    const response = await this.options.fetchCatalog({
      scope,
      headers: etag ? { 'If-None-Match': etag } : {},
    });
    if (response.status === 304 && this.snapshot) {
      await discardBody(response);
      return { kind: 'unchanged', expiresAt: now + MAX_AGE_MS };
    }
    if (response.status === 404) {
      await discardBody(response);
      return { kind: 'unavailable', retryAt: now + MAX_AGE_MS };
    }
    const catalog = await readCatalog(response);
    if (!catalog) return { kind: 'failed' };
    return {
      kind: 'replaced',
      snapshot: {
        etag: response.headers.get('etag'),
        entries: catalog.entries,
        expiresAt: now + MAX_AGE_MS,
      },
    };
  }

  private adopt(snapshot: McpRegistryCatalogSnapshot | null): void {
    if (!snapshot && !this.snapshot) return;
    this.snapshot = snapshot;
    this.servers = snapshot
      ? this.withBundledLocal(toRegistryServers(snapshot.entries))
      : this.bundled;
    for (const listener of this.listeners) listener();
  }

  private withBundledLocal(
    remote: readonly McpRegistryListServer[]
  ): McpRegistryListServer[] {
    const names = new Set(remote.map((server) => registryNameKey(server.name)));
    return sortServers([
      ...remote,
      ...this.bundledLocal.filter(
        (server) => !names.has(registryNameKey(server.name))
      ),
    ]);
  }
}
