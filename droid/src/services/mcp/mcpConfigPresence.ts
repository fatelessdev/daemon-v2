/**
 * Pre-render MCP presence probe: answers "which mcp.json files exist and how
 * many enabled servers do they declare" for the Header without loading the
 * MCP subsystem. Config loading, validation, and server lifecycle stay in
 * the MCP services; this module only reads the two well-known paths
 * boundedly and caches by file signature.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as path from 'path';

import { writeFile as writeFileAtomic } from 'atomically';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import { logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { isMissingFileError } from '@factory/runtime/json-store';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { normalizeServerName } from '@factory/utils/mcp/normalizeServerName';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { PLUGIN_MCP_SERVER_NAMES_CACHE_VERSION } from '@/services/mcp/constants';
import {
  type PluginMcpServerNamesCache,
  PluginMcpServerNamesCacheSchema,
  StartupMcpConfigSchema,
} from '@/services/mcp/schemas';
import type { McpConfigPresence } from '@/services/mcp/types';
import { readBoundedRegularFileSync } from '@/utils/boundedFileRead';

import type { PluginMcpServerNamesByLayer } from '@factory/runtime/settings';

const MAX_STARTUP_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_CACHED_MCP_PRESENCE_SNAPSHOTS = 64;
const PLUGIN_MCP_SERVER_NAMES_CACHE_DIRECTORY = 'cache/mcp-startup';
const MAX_PLUGIN_MCP_SERVER_NAMES_CACHE_BYTES = 64 * 1024;
const MAX_CACHED_PLUGIN_MCP_SERVER_NAMES = 256;

type StartupMcpConfigReadResult =
  | { status: 'missing' }
  | { status: 'error' }
  | { status: 'loaded'; content: string };

const presenceByGitRoot = new Map<
  string,
  { presence: McpConfigPresence; signatures: string }
>();
const pendingPluginServerNamesWrites = new Map<string, Promise<void>>();

function getPresenceRoot(gitRoot: string | null): string {
  return gitRoot ?? getAgentWorkingDirectory();
}

/**
 * Keyed by working directory, not git root: folder settings below the root
 * can disable plugin servers, so each directory records its own projection.
 */
export function getPluginMcpServerNamesCachePath(
  workingDirectory: string
): string {
  const key = createHash('sha256')
    .update(workingDirectory)
    .digest('hex')
    .slice(0, 32);
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    PLUGIN_MCP_SERVER_NAMES_CACHE_DIRECTORY,
    `${key}.json`
  );
}

export function getUserAndProjectMcpConfigPaths(
  gitRoot: string | null
): string[] {
  const projectRoot = gitRoot ?? getAgentWorkingDirectory();
  return [
    path.join(getFactoryHome(), getFactoryDirName(), 'mcp.json'),
    path.join(projectRoot, '.factory', 'mcp.json'),
  ];
}

function getFileSignatureSync(filePath: string): string {
  try {
    const stats = fs.statSync(filePath);
    return [
      stats.dev,
      stats.ino,
      stats.size,
      stats.mtimeMs,
      stats.ctimeMs,
    ].join(':');
  } catch (error) {
    return isMissingFileError(error, filePath) ? 'missing' : 'error';
  }
}

function getConfigSignatures(filePaths: string[]): string {
  return filePaths.map(getFileSignatureSync).join('|');
}

function readStartupMcpConfigFileSync(
  filePath: string,
  maxBytes = MAX_STARTUP_MCP_CONFIG_BYTES
): StartupMcpConfigReadResult {
  try {
    const { content } = readBoundedRegularFileSync(filePath, maxBytes);
    return content === undefined
      ? { status: 'error' }
      : { status: 'loaded', content };
  } catch (error) {
    return isMissingFileError(error, filePath)
      ? { status: 'missing' }
      : { status: 'error' };
  }
}

function collectServerDisabledFlags(
  filePath: string,
  disabledByName: Map<string, boolean>
): boolean {
  const read = readStartupMcpConfigFileSync(filePath);
  if (read.status === 'missing') return false;
  if (read.status === 'error') return true;

  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(read.content, errors);
  if (errors.length > 0) return true;
  const result = StartupMcpConfigSchema.safeParse(parsed);
  if (!result.success) return true;

  for (const [name, config] of Object.entries(result.data.mcpServers ?? {})) {
    disabledByName.set(normalizeServerName(name), config.disabled === true);
  }
  return false;
}

/**
 * A missing, oversized, or corrupt cache contributes nothing and is not a
 * config error: it is Droid's own file, and the live MCP status replaces the
 * startup count once McpService runs.
 */
function readPluginServerNamesCache(
  filePath: string,
  root: string
): PluginMcpServerNamesCache | null {
  const read = readStartupMcpConfigFileSync(
    filePath,
    MAX_PLUGIN_MCP_SERVER_NAMES_CACHE_BYTES
  );
  if (read.status !== 'loaded') return null;
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(read.content, errors);
  if (errors.length > 0) return null;
  const result = PluginMcpServerNamesCacheSchema.safeParse(parsed);
  return result.success && result.data.root === root ? result.data : null;
}

function markServersEnabled(
  serverNames: readonly string[],
  disabledByName: Map<string, boolean>
): void {
  for (const name of serverNames) {
    disabledByName.set(normalizeServerName(name), false);
  }
}

async function writePluginServerNamesCache(
  cachePath: string,
  payload: string,
  isEmptyOrUnbounded: boolean
): Promise<void> {
  try {
    if (isEmptyOrUnbounded) {
      // An empty or unbounded list leaves no cache file, so the probe never
      // reports a stale count.
      await fs.promises.rm(cachePath, { force: true });
      return;
    }
    const current = readStartupMcpConfigFileSync(
      cachePath,
      MAX_PLUGIN_MCP_SERVER_NAMES_CACHE_BYTES
    );
    if (current.status === 'loaded' && current.content === payload) return;
    await writeFileAtomic(cachePath, payload, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch (error) {
    logWarn('[McpService] Failed to persist plugin MCP server names', {
      cause: error,
    });
  }
}

/**
 * Records the enabled plugin MCP server names for the next launch's startup
 * probe. An empty list removes the cache so projects without plugin servers
 * leave no file behind. Failures are logged and leave the previous cache.
 * Writes to one cache file run in call order, so an older update can never
 * land after a newer one.
 */
export function persistPluginMcpServerNames(
  workingDirectory: string,
  serverNames: PluginMcpServerNamesByLayer
): Promise<void> {
  const cachePath = getPluginMcpServerNamesCachePath(workingDirectory);
  const cache: PluginMcpServerNamesCache = {
    version: PLUGIN_MCP_SERVER_NAMES_CACHE_VERSION,
    root: workingDirectory,
    ...serverNames,
  };
  const payload = JSON.stringify(cache);
  const nameCount = cache.org.length + cache.project.length + cache.user.length;
  const isEmptyOrUnbounded =
    nameCount === 0 ||
    nameCount > MAX_CACHED_PLUGIN_MCP_SERVER_NAMES ||
    Buffer.byteLength(payload, 'utf8') >
      MAX_PLUGIN_MCP_SERVER_NAMES_CACHE_BYTES;

  const previous = pendingPluginServerNamesWrites.get(cachePath);
  const write = (previous ?? Promise.resolve()).then(() =>
    writePluginServerNamesCache(cachePath, payload, isEmptyOrUnbounded)
  );
  pendingPluginServerNamesWrites.set(cachePath, write);
  void write.finally(() => {
    if (pendingPluginServerNamesWrites.get(cachePath) === write) {
      pendingPluginServerNamesWrites.delete(cachePath);
    }
  });
  return write;
}

/**
 * Projects the user+project MCP config union for startup UI, plus the plugin
 * servers the previous launch recorded for this project. Sources apply in the
 * settings hierarchy's order, lowest first, each overriding by normalized
 * server name: user plugins, user mcp.json, project plugins, project
 * mcp.json, org plugins. Plugin servers come from the names McpService last
 * recorded, so a plugin install shows up once McpService has loaded it.
 * Snapshots are cached per git root and working directory with the
 * input-file signatures, so
 * repeated mounts share one bounded synchronous read while an mcp.json edit
 * (or a later mount from another repository) recomputes instead of serving
 * stale presence.
 */
export function getMcpConfigPresenceSync(
  gitRoot: string | null
): McpConfigPresence {
  const workingDirectory = getAgentWorkingDirectory();
  const cacheKey = `${getPresenceRoot(gitRoot)}\0${workingDirectory}`;
  const [userConfigPath, projectConfigPath] =
    getUserAndProjectMcpConfigPaths(gitRoot);
  const pluginCachePath = getPluginMcpServerNamesCachePath(workingDirectory);
  const filePaths = [...new Set([userConfigPath, projectConfigPath])];
  const signatures = getConfigSignatures([pluginCachePath, ...filePaths]);
  const cached = presenceByGitRoot.get(cacheKey);
  if (cached && cached.signatures === signatures) return cached.presence;

  const disabledByName = new Map<string, boolean>();
  const pluginNames = readPluginServerNamesCache(
    pluginCachePath,
    workingDirectory
  );
  markServersEnabled(pluginNames?.user ?? [], disabledByName);
  let hasError = collectServerDisabledFlags(userConfigPath, disabledByName);
  markServersEnabled(pluginNames?.project ?? [], disabledByName);
  if (projectConfigPath !== userConfigPath) {
    hasError =
      collectServerDisabledFlags(projectConfigPath, disabledByName) || hasError;
  }
  markServersEnabled(pluginNames?.org ?? [], disabledByName);

  const presence: McpConfigPresence = {
    count: disabledByName.size,
    hasEnabled: [...disabledByName.values()].some((disabled) => !disabled),
    hasError,
  };
  presenceByGitRoot.delete(cacheKey);
  presenceByGitRoot.set(cacheKey, { presence, signatures });
  while (presenceByGitRoot.size > MAX_CACHED_MCP_PRESENCE_SNAPSHOTS) {
    const oldestKey = presenceByGitRoot.keys().next().value;
    if (oldestKey === undefined) break;
    presenceByGitRoot.delete(oldestKey);
  }
  return presence;
}
