import * as fs from 'fs';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { getErrorCode, isMissingPathError } from '@factory/utils/errors';

import { checkFileExists } from './fileLoaders';

const SKILL_PROMPT_FILE = 'SKILL.md';

/**
 * The visited set for a walk, seeded with the base directory's canonical
 * path; null when the base directory is absent. Other canonicalization
 * errors propagate to the caller.
 */
async function visitedFromBase(baseDir: string): Promise<Set<string> | null> {
  try {
    return new Set([await fs.promises.realpath(baseDir)]);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

/**
 * Canonical identity of a nested entry for cycle protection, or null when the
 * entry was already visited or cannot be canonicalized; such an entry is not
 * traversed.
 *
 * A symlink whose target is gone is an absent entry and is skipped silently.
 * Any other failure is reported, unless the caller's preceding file check on
 * this entry (its SKILL.md or its symlink target) just reported the same
 * error code: one report per entry and code per pass.
 */
async function canonicalPathIfUnvisited(
  dirPath: string,
  visited: Set<string>,
  reportedErrorCode?: string
): Promise<string | null> {
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(dirPath);
  } catch (err) {
    const alreadyReported =
      reportedErrorCode !== undefined &&
      getErrorCode(err) === reportedErrorCode;
    if (!isMissingPathError(err) && !alreadyReported) {
      logWarn('Skipping unresolvable path during discovery', { cause: err });
    }
    return null;
  }
  if (visited.has(realPath)) return null;
  visited.add(realPath);
  return realPath;
}

async function readDirEntries(dirPath: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    logWarn('Skipping unreadable directory during discovery', { cause: err });
    return [];
  }
}

async function walkSkillDirectories(
  baseDir: string,
  visited: Set<string>
): Promise<string[]> {
  const entries = await readDirEntries(baseDir);
  const dirs = entries
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .sort((a, b) => a.name.localeCompare(b.name));
  const nested: string[][] = [];
  for (const dir of dirs) {
    const dirPath = path.join(baseDir, dir.name);
    const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
    let checked = await checkFileExists(promptFile);
    if (checked === true) {
      nested.push([dirPath]);
      continue;
    }
    if (checked === false && dir.isSymbolicLink()) {
      checked = await checkFileExists(dirPath);
      if (checked === true) continue;
    }
    const reportedErrorCode = checked === false ? undefined : checked.errorCode;
    if (
      (await canonicalPathIfUnvisited(dirPath, visited, reportedErrorCode)) !=
      null
    ) {
      nested.push(await walkSkillDirectories(dirPath, visited));
    }
  }

  return nested.flat();
}

/**
 * Recursively find all directories containing SKILL.md under a base skills directory.
 * If a directory has SKILL.md, it's treated as a skill directory.
 * If not, its subdirectories are searched recursively.
 * Tracks visited real paths to avoid infinite loops from symlink cycles.
 *
 * Resolves to [] when `baseDir` is absent (ENOENT or ENOTDIR). Rejects with
 * any other `realpath` error, so callers treat a base that exists but cannot
 * be canonicalized as a folder-level failure rather than an empty folder.
 * A base that canonicalizes but cannot be read is logged and yields [].
 * A nested directory without a detected SKILL.md is walked as a group: if it
 * cannot be canonicalized it is skipped (silently when missing), if it cannot
 * be read it is logged and contributes nothing, and its siblings are still
 * discovered either way. A symlink whose target is a file is ignored like a
 * regular file.
 */
export async function findSkillDirectories(baseDir: string): Promise<string[]> {
  const visited = await visitedFromBase(baseDir);
  return visited == null ? [] : walkSkillDirectories(baseDir, visited);
}

/**
 * Synchronously collect SKILL.md file paths from a skills directory tree.
 * Used by file watchers to enumerate individual skill files for targeted
 * watching without opening FDs for non-settings files.
 * Limited to maxDepth 3 (skills/group/nested-skill/SKILL.md).
 */
export function collectSkillFilesSync(
  dir: string,
  targets: string[],
  depth = 0
): void {
  if (depth > 3) return;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectSkillFilesSync(fullPath, targets, depth + 1);
      } else if (entry.name === SKILL_PROMPT_FILE) {
        targets.push(fullPath);
      }
    }
  } catch (err) {
    logWarn('Failed to read skill files directory', { cause: err });
  }
}

async function walkCommandFiles(
  baseDir: string,
  visited: Set<string>
): Promise<string[]> {
  const entries = await readDirEntries(baseDir);
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(baseDir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await checkFileExists(fullPath);
        if (target === true) return [fullPath];
        const reportedErrorCode =
          target === false ? undefined : target.errorCode;
        return (await canonicalPathIfUnvisited(
          fullPath,
          visited,
          reportedErrorCode
        )) == null
          ? []
          : walkCommandFiles(fullPath, visited);
      }
      if (entry.isDirectory()) {
        return (await canonicalPathIfUnvisited(fullPath, visited)) == null
          ? []
          : walkCommandFiles(fullPath, visited);
      }
      return [fullPath];
    })
  );

  return nested.flat();
}

/**
 * Recursively find all command files under a base commands directory.
 * Descends into subdirectories to discover nested command files.
 * Tracks visited real paths to avoid infinite loops from symlink cycles.
 *
 * Resolves to [] when `baseDir` is absent (ENOENT or ENOTDIR). Rejects with
 * any other `realpath` error, so callers treat a base that exists but cannot
 * be canonicalized as a folder-level failure rather than an empty folder.
 * A directory that canonicalizes but cannot be read, the base included, is
 * logged and contributes nothing. Nested command directories that cannot be
 * canonicalized are skipped (missing ones silently) and their siblings are
 * still discovered. A symlink to a file is returned like a regular command
 * file.
 */
export async function findCommandFiles(baseDir: string): Promise<string[]> {
  const visited = await visitedFromBase(baseDir);
  return visited == null ? [] : walkCommandFiles(baseDir, visited);
}
