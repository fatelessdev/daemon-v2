import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

import z from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import {
  LsCliParams,
  directoryEntrySchema,
  lsResultSchema,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { logInfo } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { matchesGlobPattern } from '@factory/utils/text';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { prepareToolChildProcessEnv } from '@/sandbox/env';
import { getSandboxService } from '@/services/SandboxService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { extractFilenameFromLine } from '@/tools/executors/client/extractFilenameFromLine';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';

const DIRECTORY_LISTING_TIMEOUT_MS = 10000;
const DIRECTORY_LISTING_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Filter directory output based on ignore patterns
 */
function filterDirectoryOutput(
  output: string,
  ignorePatterns: string[],
  platform: NodeJS.Platform
): string {
  if (!ignorePatterns || ignorePatterns.length === 0) {
    return output;
  }

  const lines = output.split('\n');
  const filteredLines = lines.filter((line) => {
    const filename = extractFilenameFromLine(line, platform);

    // Keep non-file lines (headers, totals, etc)
    if (!filename) return true;

    // Check if filename matches any ignore pattern
    for (const pattern of ignorePatterns) {
      if (matchesGlobPattern(filename, pattern)) {
        return false; // Filter out this line
      }
    }

    return true;
  });

  return filteredLines.join('\n');
}

function matchesAnyIgnorePattern(
  name: string,
  ignorePatterns: string[]
): boolean {
  return ignorePatterns.some((pattern) => matchesGlobPattern(name, pattern));
}

/**
 * Recover a listing row's real entry name from its parsed text by longest match
 * over the exact readdir entries: the winner is the longest entry that the text
 * either equals or is followed by " -> " (a symlink row "name -> target"). This
 * disambiguates a symlink whose name itself contains " -> " from a shorter
 * sibling, so "a -> b -> /t" resolves to entry "a -> b", not "a". Null when no
 * entry matches (headers, "."/".."/"total", mis-parses) so filtering fails
 * closed.
 */
function resolveEntryName(parsed: string, entries: string[]): string | null {
  let best: string | null = null;
  for (const name of entries) {
    if (parsed === name || parsed.startsWith(`${name} -> `)) {
      if (best === null || name.length > best.length) best = name;
    }
  }
  return best;
}

/**
 * Keep only native listing lines whose entry maps to a sandbox-authorized name.
 * Each row's true name is recovered against the exact readdir set (never by a
 * naive " -> " split), and a row is kept only if its resolved owner is
 * authorized, so a denied symlink sharing a prefix with an authorized sibling
 * cannot leak. Unmatched rows ("."/".."/"total", mis-parses) drop (fail closed).
 */
function filterToAuthorizedEntries(
  output: string,
  visibleEntries: string[],
  authorized: Set<string>,
  platform: NodeJS.Platform
): string {
  const entrySet = new Set(visibleEntries);
  const kept = output.split('\n').filter((line) => {
    const parsed = extractFilenameFromLine(line, platform);
    if (parsed === null) return false;
    // Fast path: a non-symlink row's parsed text is the exact entry name.
    if (entrySet.has(parsed)) return authorized.has(parsed);
    const name = resolveEntryName(parsed, visibleEntries);
    return name !== null && authorized.has(name);
  });
  return kept.join('\n');
}

/**
 * The exact entry names the sandbox read policy lets a listing reveal. Every
 * name passes when the sandbox is disabled.
 */
function authorizedEntryNames(
  absoluteDirectory: string,
  visibleEntries: string[],
  scopedAllowReadPaths: string[]
): Set<string> {
  const sandbox = getSandboxService();
  if (!sandbox.isEnabled()) {
    return new Set(visibleEntries);
  }
  const { deniedEntries } = sandbox.checkDirectoryReadPolicy(
    absoluteDirectory,
    visibleEntries,
    scopedAllowReadPaths
  );
  return new Set(visibleEntries.filter((name) => !deniedEntries.has(name)));
}

/**
 * Conceal sandbox-denied entries from a listing. No-op when disabled. Denied
 * entries are decided from exact readdir names (not lossy `ls` text) via a batch
 * policy pass; the native listing is then filtered to only the authorized names,
 * so denied children (and "."/".."/"total") cannot survive.
 *
 * `scopedAllowReadPaths` carries a tool-call-scoped Allow Once grant so children
 * of a just-approved directory list, while the credential floor still conceals.
 */
function applySandboxReadPolicy(
  nativeOutput: string,
  absoluteDirectory: string,
  ignorePatterns: string[],
  platform: NodeJS.Platform,
  scopedAllowReadPaths: string[]
): string {
  const sandbox = getSandboxService();
  if (!sandbox.isEnabled()) {
    return nativeOutput;
  }

  let entryNames: string[];
  try {
    entryNames = fs.readdirSync(absoluteDirectory);
  } catch (error) {
    // Cannot enumerate exact entries → surface an error rather than fall back
    // to the lossy native listing (leak) or an empty result (false "empty").
    throw new MetaError(
      'Sandboxed directory listing could not enumerate entries',
      { cause: error instanceof Error ? error.message : String(error) }
    );
  }

  const visibleEntries = entryNames.filter(
    (name) => !matchesAnyIgnorePattern(name, ignorePatterns)
  );
  return filterToAuthorizedEntries(
    nativeOutput,
    visibleEntries,
    authorizedEntryNames(
      absoluteDirectory,
      visibleEntries,
      scopedAllowReadPaths
    ),
    platform
  );
}

type DirectoryEntry = z.infer<typeof directoryEntrySchema>;
// The direct call still renders the native listing text; a program receives
// the declared entries.
type LsResult = string | z.infer<typeof lsResultSchema>;

function direntType(dirent: fs.Dirent): DirectoryEntry['type'] {
  return dirent.isSymbolicLink()
    ? 'symlink'
    : dirent.isDirectory()
      ? 'directory'
      : dirent.isFile()
        ? 'file'
        : 'other';
}

/**
 * List a directory as entries, under the same ignore patterns and sandbox
 * read policy as the native text listing. Sorted by name; no "." or "..".
 */
async function listDirectoryEntries(
  absoluteDirectory: string,
  ignorePatterns: string[],
  scopedAllowReadPaths: string[]
): Promise<DirectoryEntry[]> {
  const dirents = await fs.promises.readdir(absoluteDirectory, {
    withFileTypes: true,
  });
  const visible = dirents.filter(
    (dirent) => !matchesAnyIgnorePattern(dirent.name, ignorePatterns)
  );
  const authorized = authorizedEntryNames(
    absoluteDirectory,
    visible.map((dirent) => dirent.name),
    scopedAllowReadPaths
  );
  const entries = await Promise.all(
    visible
      .filter((dirent) => authorized.has(dirent.name))
      .map(async (dirent): Promise<DirectoryEntry | null> => {
        try {
          const stat = await fs.promises.lstat(
            path.join(absoluteDirectory, dirent.name)
          );
          return {
            name: dirent.name,
            type: direntType(dirent),
            size: stat.size,
          };
        } catch (error) {
          // Removed between readdir and lstat: there is no entry to report.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      })
  );
  return entries
    .filter((entry) => entry !== null)
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
}

/**
 * List a directory via native `ls`/PowerShell. The path is passed as a discrete
 * argument (POSIX) or via -LiteralPath env (Windows) and spawned without a
 * shell, so shell metacharacters in the path cannot break out.
 */
async function listDirectoryNative(
  targetDirectory: string,
  ignorePatterns?: string[]
): Promise<string> {
  const platform = process.platform;
  const isWindows = platform === 'win32';

  const file = isWindows ? 'powershell.exe' : 'ls';
  const args = isWindows
    ? [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-ChildItem -Force -LiteralPath $env:LS_TARGET_DIR | Format-Table -AutoSize',
      ]
    : ['-la', '--', targetDirectory];

  logInfo('[Tool] Native directory listing started', { command: file });

  return new Promise<string>((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: getAgentWorkingDirectory(),
        timeout: DIRECTORY_LISTING_TIMEOUT_MS,
        maxBuffer: DIRECTORY_LISTING_MAX_BUFFER,
        encoding: 'utf8',
        env: {
          ...prepareToolChildProcessEnv(process.env),
          ...(isWindows ? { LS_TARGET_DIR: targetDirectory } : {}),
        },
      },
      (error, stdout) => {
        if (error) {
          const err = error as { killed?: boolean; code?: number | string };

          // execFile sets killed=true both on timeout and on maxBuffer
          // overflow; only the former is an actual timeout.
          if (
            err.killed === true &&
            err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ) {
            reject(
              new MetaError('Directory listing timed out', {
                timeout: DIRECTORY_LISTING_TIMEOUT_MS,
              })
            );
            return;
          }

          const exitCode = typeof err.code === 'number' ? err.code : null;
          reject(
            new MetaError(
              `Directory listing failed with code ${err.code ?? 'unknown'}`,
              {
                exitCode,
                stdout,
              }
            )
          );
          return;
        }

        resolve(filterDirectoryOutput(stdout, ignorePatterns || [], platform));
      }
    );
  });
}

export class LsCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  LsResult
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: LsCliParams
  ): AsyncGenerator<DraftToolFeedback<LsResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { directory_path: directoryPath, ignorePatterns } = parameters;
    const { workingDirectoryFullPath } = dependencies;

    const isDotInput = directoryPath?.trim() === '.';

    try {
      // Handle undefined or empty directory path
      const targetPath = isDotInput
        ? (workingDirectoryFullPath ?? getAgentWorkingDirectory())
        : directoryPath || getAgentWorkingDirectory();

      // Validate absolute path when provided
      if (!isDotInput && directoryPath && !path.isAbsolute(directoryPath)) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError:
            'directory_path must be an absolute path, not a relative path',
          userError: 'Directory path must be absolute',
        };
        return;
      }

      const absolutePath = path.resolve(targetPath);
      await getSpaceSyncService().refreshForRead([absolutePath]);

      if (dependencies.programmaticExecution) {
        const entries = await listDirectoryEntries(
          absolutePath,
          ignorePatterns ?? [],
          dependencies.sandboxScopedReadPaths ?? []
        );
        await queueDynamicContext({
          touchedDirs: [absolutePath],
          scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
        });
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: entries,
        };
        return;
      }

      // Use native commands to list directory contents
      const nativeResult = await listDirectoryNative(
        absolutePath,
        ignorePatterns
      );

      // Enforce the sandbox read policy on exact directory entries so a denied
      // child cannot be revealed by listing an allowed parent. An Allow Once
      // approval for this directory is threaded in so its children still list.
      const result = applySandboxReadPolicy(
        nativeResult,
        absolutePath,
        ignorePatterns ?? [],
        process.platform,
        dependencies.sandboxScopedReadPaths ?? []
      );

      // Check if directory is empty (ls -la will show . and .. even in empty dirs)
      // Consider it empty if only shows headers or just . and ..
      const lines = result.split('\n').filter((line) => line.trim());
      const hasActualContent = lines.some((line) => {
        const filename = extractFilenameFromLine(line, process.platform);
        return filename && filename !== '.' && filename !== '..';
      });

      const maybeEmptyResult = hasActualContent ? result : 'Empty directory';

      await queueDynamicContext({
        touchedDirs: [absolutePath],
        scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: maybeEmptyResult,
        ...(isDotInput
          ? {
              llmReminders: [
                `WARNING: '.' was replaced with '${absolutePath}'. Use absolute paths in subsequent tool calls.`,
              ],
            }
          : {}),
      };
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }

      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `LS tool call failed: ${errorMessage}`,
        userError: 'Failed to list directory',
      };
    }
  }
}
