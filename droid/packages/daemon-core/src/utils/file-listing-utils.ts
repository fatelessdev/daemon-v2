import fs from 'fs';
import path from 'path';

import { FILE_LISTING_EXCLUDED_FILE } from './constants';

const READDIR_BATCH_SIZE = 16;

interface BreadthFirstSkeletonOptions {
  showHidden: boolean;
  /** Stop before including a level that would push the walk past this count. */
  maxEntries: number;
  /** Deepest level (in path segments) the walk may enumerate. */
  maxDepth: number;
  timeoutMs: number;
  excludedDirNames?: readonly string[];
}

/**
 * Builds a test for whether a POSIX path contains one of `dirNames` as whole
 * segments at any depth (`go/pkg/mod` spans three). Compile once per name
 * list: the returned test is one native regex scan with no per-call
 * allocation, which matters on the per-candidate file-search filter.
 */
export function compileExcludedDirectoryMatcher(
  dirNames: readonly string[]
): (posixPath: string) => boolean {
  if (dirNames.length === 0) return () => false;
  const alternatives = dirNames
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const pattern = new RegExp(`(?:^|/)(?:${alternatives})(?:/|$)`);
  return (posixPath) => pattern.test(posixPath);
}

type WorkspaceRelativePathResult =
  | { ok: true; path: string }
  | { ok: false; reason: 'empty' | 'escapes' };

/**
 * Normalize a client-supplied workspace-relative path to POSIX form without
 * a leading `./` or trailing slashes, and reject anything that could name a
 * location outside the working directory lexically: absolute paths
 * (including `//` and drive letters) and `.` or `..` segments. Symlinks
 * still need a realpath containment check by the caller.
 */
export function normalizeWorkspaceRelativePath(
  input: string
): WorkspaceRelativePathResult {
  const normalized = input
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (normalized.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    return { ok: false, reason: 'escapes' };
  }
  return { ok: true, path: normalized };
}

/**
 * The paths of a `--files --null --path-separator /` listing. NUL is the only
 * framing (a path can itself contain a newline) and every byte between two
 * NULs belongs to the path, so nothing is trimmed or rewritten.
 */
export function normalizeRipgrepStdout(stdout: string): string[] {
  if (stdout === '') {
    return [];
  }
  return (stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout)
    .split('\0')
    .map((file) => (file.startsWith('./') ? file.substring(2) : file));
}

// Only the host's own separator converts: on POSIX a backslash is a byte of
// a file name.
export function toPosixPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

export function sortShallowestFirst(files: string[]): string[] {
  return files
    .map((file): [number, string] => [file.split('/').length, file])
    .sort(([depthA, a], [depthB, b]) => depthA - depthB || a.localeCompare(b))
    .map(([, file]) => file);
}

export function applyByteCap(
  files: string[],
  maxBytes: number
): { files: string[]; capped: boolean } {
  const byteBoundedFiles: string[] = [];
  // Account for the surrounding array brackets. Each JSON-stringified
  // path includes its quotes; subsequent entries also need a comma.
  let serializedBytes = 2;
  let capped = false;
  for (const file of files) {
    const nextBytes =
      Buffer.byteLength(JSON.stringify(file), 'utf8') +
      (byteBoundedFiles.length > 0 ? 1 : 0);
    if (serializedBytes + nextBytes > maxBytes) {
      capped = true;
      break;
    }
    serializedBytes += nextBytes;
    byteBoundedFiles.push(file);
  }
  return { files: byteBoundedFiles, capped };
}

/**
 * Bounded level-order directory walk used when a ripgrep scan produced only
 * an arbitrary depth-first prefix (timeout / buffer overflow / partial exit).
 * Guarantees that every returned level is FULLY enumerated: a level is either
 * included whole (both files and directories) or not at all, and
 * `completeDepth` reports how deep that guarantee extends.
 *
 * Gitignore semantics are intentionally NOT applied here (only the supplied
 * static exclude list): over-inclusion only happens in the dirty-scan fallback,
 * where missing entire top-level folders is the worse failure.
 */
export async function buildBreadthFirstSkeleton(
  cwd: string,
  {
    showHidden,
    maxEntries,
    maxDepth,
    timeoutMs,
    excludedDirNames = [],
  }: BreadthFirstSkeletonOptions
): Promise<{ files: string[]; directories: string[]; completeDepth: number }> {
  const isExcludedDirectory = compileExcludedDirectoryMatcher(excludedDirNames);
  const files: string[] = [];
  const directories: string[] = [];
  const startedAt = Date.now();
  let completeDepth = 0;
  let entryCount = 0;
  // Directories whose children form the next level; '' is the walk root.
  let pendingDirs: string[] = [''];

  while (
    pendingDirs.length > 0 &&
    completeDepth < maxDepth &&
    Date.now() - startedAt < timeoutMs
  ) {
    const levelFiles: string[] = [];
    const levelDirs: string[] = [];
    for (
      let start = 0;
      start < pendingDirs.length;
      start += READDIR_BATCH_SIZE
    ) {
      const batchEntries = await Promise.all(
        pendingDirs
          .slice(start, start + READDIR_BATCH_SIZE)
          .map(async (dir) => {
            try {
              return {
                dir,
                entries: await fs.promises.readdir(path.join(cwd, dir), {
                  withFileTypes: true,
                }),
              };
              // eslint-disable-next-line factory/require-catch-handling -- Silent by design: this fallback walks arbitrary user directories where EACCES holes and dirs deleted mid-walk are routine, so logging each one would be noise. The outcome is structural instead: an unreadable walk root yields completeDepth 0 (nothing guaranteed), while a deeper failure only skips that directory's children so a permission hole cannot zero out the completeness guarantee for its siblings.
            } catch {
              return { dir, entries: undefined };
            }
          })
      );
      for (const { dir, entries } of batchEntries) {
        if (!entries) {
          if (dir === '') {
            return { files: [], directories: [], completeDepth: 0 };
          }
          continue;
        }
        for (const entry of entries) {
          const name = entry.name;
          if (!showHidden && name.startsWith('.')) continue;
          if (entry.isSymbolicLink()) continue;
          const relPath = dir === '' ? name : `${dir}/${name}`;
          if (entry.isDirectory()) {
            if (isExcludedDirectory(relPath)) continue;
            levelDirs.push(relPath);
          } else if (entry.isFile()) {
            if (name === FILE_LISTING_EXCLUDED_FILE) continue;
            levelFiles.push(relPath);
          }
        }
      }
    }

    // A level only counts if it fits the budget in full; a partially
    // included level would break the "every listed level is complete"
    // contract, so drop it entirely and stop at the last full level.
    const levelEntryCount = levelFiles.length + levelDirs.length;
    if (entryCount + levelEntryCount > maxEntries) break;
    entryCount += levelEntryCount;
    files.push(...levelFiles);
    directories.push(...levelDirs);
    completeDepth += 1;
    pendingDirs = levelDirs;
  }

  return { files, directories, completeDepth };
}
