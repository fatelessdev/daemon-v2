import { createHash } from 'crypto';
import { existsSync, rmSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';

import { MAX_CACHE_TTL_MS } from '@modelcontextprotocol/client';
import { ToolSchema } from '@modelcontextprotocol/core';

import { logWarn } from '@factory/logging';
import { getActiveOrganizationId, getAuthedUser } from '@factory/runtime/auth';
import {
  isMissingFileError,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';
import { canonicalJsonStringify } from '@factory/utils/json';

import { getRuntimeAuthConfig } from '@/environment';
import {
  MCP_CATALOG_MAX_BYTES,
  MCP_CATALOG_STORE_DIRECTORY,
  MCP_CATALOG_VERSION,
} from '@/mcp/constants';
import {
  McpCatalogWriteResult,
  McpPersistedCacheScope,
  McpPersistedProtocolEra,
} from '@/mcp/enums';
import { PersistedMcpCatalogSchema } from '@/mcp/schema';
import type {
  McpCatalog,
  McpCatalogScope,
  McpCatalogFreshness,
} from '@/mcp/types';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { computeMcpServerIdentity } from '@/services/mcp/mcpServerIdentity';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type { McpServerConfig } from '@factory/common/settings';
import type { Tool } from '@modelcontextprotocol/client';

/** Legacy catalogs keep their connection lifetime; modern freshness is monotonic. */
export function isMcpCatalogFresh(
  freshness: McpCatalogFreshness | undefined
): boolean {
  return (
    freshness === undefined ||
    (freshness.cacheable && performance.now() < freshness.expiresAtMonotonicMs)
  );
}

/**
 * Whether a catalog may be written to disk, or a persisted one read back:
 * public scope, cacheable, and a positive TTL within the SDK's
 * {@link MAX_CACHE_TTL_MS} that wall-clock receipt age has not used up.
 * Accepts the tolerant persisted shape, whose `cacheScope` may be absent.
 *
 * It does not check the process-local `expiresAtMonotonicMs`, so it does
 * not say that a live catalog is still fresh: a caller that holds a live
 * listing must also check {@link isMcpCatalogFresh}. Disk eligibility alone
 * is never authority to call a tool.
 */
export function isPersistableMcpFreshness(
  freshness: Pick<McpCatalogFreshness, 'cacheable' | 'receivedAt' | 'ttlMs'> & {
    cacheScope?: string;
  }
): boolean {
  const age = Date.now() - freshness.receivedAt;
  return (
    freshness.cacheable &&
    freshness.cacheScope === McpPersistedCacheScope.Public &&
    Number.isSafeInteger(freshness.receivedAt) &&
    Number.isSafeInteger(freshness.ttlMs) &&
    freshness.ttlMs > 0 &&
    freshness.ttlMs <= MAX_CACHE_TTL_MS &&
    age >= 0 &&
    age < freshness.ttlMs
  );
}

/**
 * Stable identity of what a session registers from a catalog, so a
 * reordered or re-serialized but otherwise identical list is not a change.
 * Covers every tool field the CLI reads: a field left out here would never
 * refresh in the persisted catalog once a server changed only that field.
 */
export function digestMcpCatalog(tools: Tool[]): string {
  const entries = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, description, inputSchema, outputSchema, annotations }) => [
      name,
      description,
      inputSchema,
      outputSchema,
      annotations,
    ]);
  return createHash('sha256')
    .update(canonicalJsonStringify(entries))
    .digest('hex');
}

/**
 * The principal this process's MCP catalogs persist under, or undefined
 * when none is verified (unauthenticated, or identity resolution failed):
 * without one, nothing is seeded or persisted. Same scope the process's
 * other per-principal state uses; the operator is known only to a hosted
 * session, through the daemon connection that admitted it, so a daemon
 * resolving its own scope never carries one.
 */
export async function resolveMcpCatalogScope(): Promise<
  McpCatalogScope | undefined
> {
  try {
    const config = getRuntimeAuthConfig();
    const [user, activeOrganizationId] = await Promise.all([
      getAuthedUser(config),
      getActiveOrganizationId(config),
    ]);
    if (!user) {
      return undefined;
    }
    const operatorUserId =
      getAgentRuntimeScope()?.daemonConnection?.user.operator?.userId;
    return {
      userId: user.userId,
      orgId: activeOrganizationId ?? user.orgId ?? '',
      ...(operatorUserId !== undefined ? { operatorUserId } : {}),
    };
  } catch (error) {
    logWarn('[McpCatalogStore] MCP catalog principal unresolved', {
      cause: error,
    });
    return undefined;
  }
}

interface McpServerConfigIdentityInput {
  serverName: string;
  config: McpServerConfig;
  cwd: string;
}

/**
 * What identifies one configured server across processes. Connection
 * material enters only as the transport identity (type, url or command and
 * args) and the *names* of configured env variables and headers: a rotated
 * secret keeps its identity, while an edited config never inherits
 * another's. A stdio server also keys on the directory it is spawned in,
 * since the same command and args run a different program in another
 * project.
 */
function mcpServerConfigIdentity({
  serverName,
  config,
  cwd,
}: McpServerConfigIdentityInput): [string, string, string[], string] {
  const isRemote = config.type === 'http' || config.type === 'sse';
  const configuredNames = Object.keys(
    isRemote ? (config.headers ?? {}) : (config.env ?? {})
  ).sort();
  return [
    serverName,
    computeMcpServerIdentity(config),
    configuredNames,
    isRemote ? '' : path.resolve(cwd),
  ];
}

/** Store key for one server, as one principal sees it. */
export function mcpCatalogKey({
  scope,
  ...server
}: McpServerConfigIdentityInput & { scope: McpCatalogScope }): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope.userId,
        scope.orgId,
        scope.operatorUserId ?? '',
        ...mcpServerConfigIdentity(server),
      ])
    )
    .digest('hex');
}

/**
 * Store key for one server's protocol era. A server's era does not depend on
 * who connects, so unlike {@link mcpCatalogKey} it carries no principal.
 */
export function mcpProtocolEraKey(
  server: McpServerConfigIdentityInput
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['protocol-era', ...mcpServerConfigIdentity(server)])
    )
    .digest('hex');
}

/**
 * The last settled tool catalog of each MCP server, one file per
 * {@link mcpCatalogKey}, so the next session can register a server's tools
 * before its live connection settles. Disk is a best-effort startup hint:
 * a seed only decides which tools the model sees until the live list
 * arrives, and never authorizes a call. Concurrent writers race to an
 * atomic rename where either result is a valid hint.
 */
export class McpCatalogStore {
  private readonly dir: string;

  constructor(storageDir: string) {
    this.dir = path.join(storageDir, MCP_CATALOG_STORE_DIRECTORY);
  }

  /**
   * Undefined for a missing, unreadable, outdated, or expired file, and for
   * a path that is not a regular file or exceeds {@link MCP_CATALOG_MAX_BYTES};
   * never throws.
   */
  async read(key: string): Promise<McpCatalog | undefined> {
    const filePath = this.pathFor(key);
    try {
      const { content } = await readBoundedRegularFile(
        filePath,
        MCP_CATALOG_MAX_BYTES
      );
      if (content === undefined) {
        logWarn(
          '[McpCatalogStore] Ignoring a persisted tool catalog that is not a regular file within the size cap'
        );
        return undefined;
      }
      return this.parseCatalog(content);
    } catch (error) {
      if (!isMissingFileError(error, filePath)) {
        logWarn(
          '[McpCatalogStore] Ignoring unreadable persisted tool catalog',
          {
            cause: error,
          }
        );
      }
      return undefined;
    }
  }

  private parseCatalog(content: string): McpCatalog | undefined {
    const { serverName, digest, tools, freshness, protocolEra } =
      PersistedMcpCatalogSchema.parse(JSON.parse(content));
    const catalog = {
      serverName,
      digest,
      tools: ToolSchema.array().parse(tools),
    };
    // A record without an era is read under legacy policy: a seed with no
    // TTL that stands in only until the live connection lists its tools.
    // The missing field does not say which era the server negotiated.
    if (
      protocolEra === undefined ||
      protocolEra === McpPersistedProtocolEra.Legacy
    ) {
      return catalog;
    }
    if (
      protocolEra !== McpPersistedProtocolEra.Modern ||
      !freshness ||
      !isPersistableMcpFreshness(freshness)
    ) {
      return undefined;
    }
    const age = Date.now() - freshness.receivedAt;
    return {
      ...catalog,
      freshness: {
        ...freshness,
        cacheScope: McpPersistedCacheScope.Public,
        expiresAtMonotonicMs: performance.now() + freshness.ttlMs - age,
      },
    };
  }

  /**
   * Persists a legacy catalog, or a modern one that is public, cacheable,
   * and still within a positive TTL. Any other modern listing is not saved,
   * and an older file for its key is removed so it no longer seeds tools.
   * A catalog past {@link MCP_CATALOG_MAX_BYTES} is not saved either, since
   * {@link read} would refuse it, and the older file is removed likewise. A
   * save that fails for any other reason keeps the older file. Never throws.
   */
  write(key: string, catalog: McpCatalog): McpCatalogWriteResult {
    const { freshness } = catalog;
    if (
      freshness &&
      !(isPersistableMcpFreshness(freshness) && isMcpCatalogFresh(freshness))
    ) {
      this.removeExistingFiles(key);
      return McpCatalogWriteResult.NotPersisted;
    }
    const filePath = this.pathFor(key);
    try {
      const tooLarge = saveJsonFileAtomic(
        filePath,
        `${filePath}.bak`,
        {
          version: MCP_CATALOG_VERSION,
          serverName: catalog.serverName,
          digest: catalog.digest,
          tools: catalog.tools,
          protocolEra: freshness
            ? McpPersistedProtocolEra.Modern
            : McpPersistedProtocolEra.Legacy,
          ...(freshness
            ? {
                freshness: {
                  cacheable: freshness.cacheable,
                  cacheScope: freshness.cacheScope,
                  receivedAt: freshness.receivedAt,
                  ttlMs: freshness.ttlMs,
                },
              }
            : {}),
          savedAt: Date.now(),
        },
        {
          throwOnError: true,
          maxExistingBytes: MCP_CATALOG_MAX_BYTES,
          maxBytes: MCP_CATALOG_MAX_BYTES,
        }
      );
      if (!tooLarge) {
        return McpCatalogWriteResult.Persisted;
      }
      logWarn(
        '[McpCatalogStore] Not persisting a tool catalog past the size cap',
        { reason: 'catalog-too-large', size: tooLarge.size }
      );
      this.removeExistingFiles(key);
    } catch (error) {
      logWarn('[McpCatalogStore] Failed to persist MCP tool catalog', {
        cause: error,
      });
    }
    return McpCatalogWriteResult.NotPersisted;
  }

  /**
   * Synchronous so a removal can never land after, and delete, a later write
   * for the same key from this process. Checks existence first: a private or
   * zero-TTL server reaches this on every listing, almost always with no file.
   */
  private removeExistingFiles(key: string): void {
    for (const target of this.filesFor(key)) {
      try {
        if (existsSync(target)) rmSync(target, { force: true });
      } catch (error) {
        logWarn('[McpCatalogStore] Failed to remove a stale tool catalog', {
          cause: error,
        });
      }
    }
  }

  async delete(key: string): Promise<void> {
    await Promise.all(
      this.filesFor(key).map((target) => fs.rm(target, { force: true }))
    );
  }

  private filesFor(key: string): string[] {
    const filePath = this.pathFor(key);
    return [filePath, `${filePath}.bak`];
  }

  private pathFor(key: string): string {
    return path.join(this.dir, `${key}.json`);
  }
}
