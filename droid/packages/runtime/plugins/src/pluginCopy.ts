import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { CLAUDE_PLUGIN_DIR, FACTORY_PLUGIN_DIR } from './constants';

const CLAUDE_AGENTS_DIR = 'agents';
const FACTORY_DROIDS_DIR = 'droids';
const CLAUDE_MCP_FILE = '.mcp.json';
const FACTORY_MCP_FILE = 'mcp.json';
// Bytes the { mcpServers } wrapper adds to a translated Claude .mcp.json.
const MCP_WRAPPER_BYTES = '{"mcpServers":}'.length;

type PluginFormat = 'factory' | 'claude' | 'unknown';

const NestedMcpDocumentSchema = z.object({
  mcpServers: z.record(z.string(), z.unknown()),
});

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(dirPath);
    return stats.isDirectory();
  } catch (err) {
    if (getErrorCode(err) !== 'ENOENT') {
      logWarn('Failed to stat plugin directory while copying', { cause: err });
    }
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(filePath);
    return stats.isFile();
  } catch (err) {
    if (getErrorCode(err) !== 'ENOENT') {
      logWarn('Failed to check plugin file existence', { cause: err });
    }
    return false;
  }
}

async function detectPluginFormat(pluginPath: string): Promise<PluginFormat> {
  const factoryPluginDir = path.join(pluginPath, FACTORY_PLUGIN_DIR);
  if (await directoryExists(factoryPluginDir)) {
    return 'factory';
  }

  const claudePluginDir = path.join(pluginPath, CLAUDE_PLUGIN_DIR);
  if (await directoryExists(claudePluginDir)) {
    return 'claude';
  }

  const agentsDir = path.join(pluginPath, CLAUDE_AGENTS_DIR);
  if (await directoryExists(agentsDir)) {
    return 'claude';
  }

  const claudeMcpFile = path.join(pluginPath, CLAUDE_MCP_FILE);
  if (await fileExists(claudeMcpFile)) {
    return 'claude';
  }

  return 'unknown';
}

/**
 * A plugin directory's entries that the cache copies: symlinks never enter
 * it, nor does the repository a plugin root was cloned into.
 */
async function readCopyableEntries(
  dirPath: string,
  signal?: AbortSignal,
  isPluginRoot = false
): Promise<fs.Dirent[]> {
  signal?.throwIfAborted();
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  signal?.throwIfAborted();
  return entries.filter((entry) => {
    if (isPluginRoot && entry.name === '.git') return false;
    if (!entry.isSymbolicLink()) return true;
    logWarn('Skipping symlink in plugin');
    return false;
  });
}

/** Copies a file with its mode, or a directory with its copyable entries. */
async function copyEntry(
  entry: fs.Dirent | fs.Stats,
  srcPath: string,
  dstPath: string,
  signal?: AbortSignal,
  isPluginRoot = false
): Promise<void> {
  signal?.throwIfAborted();
  if (entry.isDirectory()) {
    await fs.promises.mkdir(dstPath, { recursive: true });
    const children = await readCopyableEntries(srcPath, signal, isPluginRoot);
    const results = await Promise.allSettled(
      children.map((child) =>
        copyEntry(
          child,
          path.join(srcPath, child.name),
          path.join(dstPath, child.name),
          signal
        )
      )
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  } else {
    await fs.promises.copyFile(srcPath, dstPath);
    const srcStats = await fs.promises.stat(srcPath);
    signal?.throwIfAborted();
    await fs.promises.chmod(dstPath, srcStats.mode);
  }
}

async function lstatIfExists(filePath: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Merges `agents/<relativeDir>` into the finished `droids/<relativeDir>` copy.
 * An entry whose cached path already exists keeps its `agents/` path, and
 * directories on both sides merge. The destination filesystem decides name
 * identity, so `Reviewer.md` matches `reviewer.md` on a case-insensitive volume.
 */
async function mergeClaudeAgents(
  sourceRoot: string,
  destRoot: string,
  relativeDir: string,
  signal?: AbortSignal
): Promise<void> {
  const sourceDir = path.join(sourceRoot, CLAUDE_AGENTS_DIR, relativeDir);
  const entries = await readCopyableEntries(sourceDir, signal);

  const results = await Promise.allSettled(
    entries.map(async (entry) => {
      signal?.throwIfAborted();
      const relativePath = path.join(relativeDir, entry.name);
      const srcPath = path.join(sourceDir, entry.name);
      const droidPath = path.join(destRoot, FACTORY_DROIDS_DIR, relativePath);
      const authored = await lstatIfExists(droidPath);

      if (!authored) {
        await copyEntry(entry, srcPath, droidPath, signal);
      } else if (entry.isDirectory() && authored.isDirectory()) {
        await mergeClaudeAgents(sourceRoot, destRoot, relativePath, signal);
      } else {
        const agentPath = path.join(destRoot, CLAUDE_AGENTS_DIR, relativePath);
        await fs.promises.mkdir(path.dirname(agentPath), { recursive: true });
        await copyEntry(entry, srcPath, agentPath, signal);
      }
    })
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

/**
 * The plugin root's Claude Code `.mcp.json` in Factory `mcp.json` shape, or
 * undefined when the root has none. Claude allows a bare server map, which
 * Factory nests under `mcpServers`.
 */
export async function readClaudeMcpDocument(
  pluginRoot: string
): Promise<unknown> {
  let content: string;
  try {
    content = await fs.promises.readFile(
      path.join(pluginRoot, CLAUDE_MCP_FILE),
      'utf-8'
    );
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(content);
  return NestedMcpDocumentSchema.safeParse(parsed).success
    ? parsed
    : { mcpServers: parsed };
}

async function copyWithTranslation(
  sourcePath: string,
  destPath: string,
  signal?: AbortSignal
): Promise<void> {
  const entries = await readCopyableEntries(sourcePath, signal, true);
  const hasDirectory = (name: string) =>
    entries.some((entry) => entry.isDirectory() && entry.name === name);
  // A Claude name translates only onto a path the plugin does not author
  // itself. Two sources for one cached file race and can corrupt it.
  const translatesClaudeMcp = !entries.some(
    (entry) => entry.name === FACTORY_MCP_FILE
  );
  const mergesClaudeAgents =
    hasDirectory(CLAUDE_AGENTS_DIR) && hasDirectory(FACTORY_DROIDS_DIR);

  const results = await Promise.allSettled(
    entries.map(async (entry) => {
      signal?.throwIfAborted();
      if (mergesClaudeAgents && entry.name === CLAUDE_AGENTS_DIR) return;
      const srcPath = path.join(sourcePath, entry.name);
      const isTranslatedMcpFile =
        translatesClaudeMcp && entry.name === CLAUDE_MCP_FILE;
      let destName = entry.name;

      if (entry.name === CLAUDE_PLUGIN_DIR) {
        destName = FACTORY_PLUGIN_DIR;
      } else if (entry.name === CLAUDE_AGENTS_DIR) {
        destName = FACTORY_DROIDS_DIR;
      } else if (isTranslatedMcpFile) {
        destName = FACTORY_MCP_FILE;
      }

      const dstPath = path.join(destPath, destName);

      if (isTranslatedMcpFile) {
        const [document, source] = await Promise.all([
          readClaudeMcpDocument(sourcePath),
          fs.promises.stat(srcPath),
        ]);
        signal?.throwIfAborted();
        // Plugin content is untrusted: indentation grows quadratically with
        // nesting, and numbers like 1e20 expand when re-serialized.
        const translated = JSON.stringify(document);
        if (Buffer.byteLength(translated) > source.size + MCP_WRAPPER_BYTES) {
          throw new MetaError(
            'Claude .mcp.json grows past its source size when translated'
          );
        }
        await fs.promises.writeFile(dstPath, translated);
      } else {
        // Claude layout names only carry meaning at the plugin root.
        await copyEntry(entry, srcPath, dstPath, signal);
      }
    })
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  // Must follow the copy above: the merge reads the cached droids/ to find
  // the paths the plugin authored.
  if (mergesClaudeAgents)
    await mergeClaudeAgents(sourcePath, destPath, '', signal);
}

export async function copyToCache(
  sourcePath: string,
  destPath: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  await fs.promises.mkdir(destPath, { recursive: true });

  const format = await detectPluginFormat(sourcePath);

  if (format === 'claude') {
    await copyWithTranslation(sourcePath, destPath, signal);
  } else {
    await copyEntry(
      await fs.promises.stat(sourcePath),
      sourcePath,
      destPath,
      signal,
      true
    );
  }
  signal?.throwIfAborted();
}
