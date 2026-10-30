import { createHash } from 'crypto';
import { rmSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';

import { ToolSchema } from '@modelcontextprotocol/core';

import { logWarn } from '@factory/logging';
import { getActiveOrganizationId, getAuthedUser } from '@factory/runtime/auth';
import {
  isMissingFileError,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';

import { getRuntimeAuthConfig } from '@/environment';
import {
  MCP_CATALOG_MAX_BYTES,
  MCP_CATALOG_STORE_DIRECTORY,
  MCP_CATALOG_VERSION,
} from '@/mcp/constants';
import { PersistedMcpCatalogSchema } from '@/mcp/schema';
import type { McpCatalog, McpCatalogScope } from '@/mcp/types';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { computeMcpServerIdentity } from '@/services/mcp/mcpServerIdentity';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type { McpServerConfig } from '@factory/common/settings';
import type { Tool } from '@modelcontextprotocol/client';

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
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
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
 * before its live connection settles.
 */
export class McpCatalogStore {
  private readonly dir: string;

  constructor(storageDir: string) {
    this.dir = path.join(storageDir, MCP_CATALOG_STORE_DIRECTORY);
  }

  /**
   * Undefined for a missing, unreadable, or outdated file, and for a path
   * that is not a regular file or exceeds {@link MCP_CATALOG_MAX_BYTES};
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
      const { serverName, digest, tools } = PersistedMcpCatalogSchema.parse(
        JSON.parse(content)
      );
      return { serverName, digest, tools: ToolSchema.array().parse(tools) };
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

  /**
   * A catalog past {@link MCP_CATALOG_MAX_BYTES} is not saved, since
   * {@link read} would refuse it, and the key's older catalog and backup are
   * removed so they no longer seed tools the server stopped listing. A save
   * that fails for any other reason keeps the older catalog.
   */
  write(key: string, catalog: McpCatalog): void {
    const filePath = this.pathFor(key);
    const tooLarge = saveJsonFileAtomic(
      filePath,
      `${filePath}.bak`,
      { version: MCP_CATALOG_VERSION, ...catalog, savedAt: Date.now() },
      {
        maxExistingBytes: MCP_CATALOG_MAX_BYTES,
        maxBytes: MCP_CATALOG_MAX_BYTES,
      }
    );
    if (!tooLarge) {
      return;
    }
    logWarn(
      '[McpCatalogStore] Not persisting a tool catalog past the size cap',
      { reason: 'catalog-too-large', size: tooLarge.size }
    );
    // Synchronous so a removal can never land after, and delete, a later
    // write for the same key.
    for (const target of this.filesFor(key)) {
      try {
        rmSync(target, { force: true });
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
