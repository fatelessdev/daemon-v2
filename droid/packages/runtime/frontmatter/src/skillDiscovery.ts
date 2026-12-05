import * as fs from 'fs';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { getErrorCode, isMissingPathError } from '@factory/utils/errors';

import { checkFileExists } from './fileLoaders';

import type { TreeCoverage } from './types';

const SKILL_PROMPT_FILE = 'SKILL.md';
const SKILLS_DIR_NAME = 'skills';

/**
 * Whether a watcher event, with a `/`-separated path relative to
 * `folderPath`, can change the loaded skills: any event on a SKILL.md under
 * skills/, or a rename there that added or removed an entry, a directory, or
 * a link. A rename that left an ordinary file in place is an asset write,
 * which macOS reports as a rename. Names compare case-insensitively because
 * discovery accepts `skill.md` under `Skills/` on a case-insensitive volume.
 */
export function isSkillTreeChange(
  eventType: fs.WatchEventType,
  folderPath: string,
  relativePath: string
): boolean {
  const parts = relativePath.toLowerCase().split('/');
  if (parts[0] !== SKILLS_DIR_NAME) return false;
  if (parts.at(-1) === SKILL_PROMPT_FILE.toLowerCase()) return true;
  if (eventType !== 'rename') return false;
  try {
    const stats = fs.lstatSync(path.join(folderPath, relativePath), {
      throwIfNoEntry: false,
    });
    return !stats || stats.isDirectory() || stats.isSymbolicLink();
  } catch (error) {
    logWarn('Treating an unreadable skills entry as changed', { cause: error });
    return true;
  }
}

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

const MAX_LINK_HOPS = 40; // Linux's ELOOP bound

/**
 * Follows `linkPath` component by component, the way the kernel resolves it:
 * `..` applies to what the preceding components resolved to. Records every
 * further link met and stops at the final target, or at the last hop of a
 * chain longer than the kernel follows.
 */
async function followLinks(
  linkPath: string
): Promise<{ via: string[]; target: string }> {
  const via: string[] = [];
  let resolved = path.dirname(linkPath);
  const pending = [path.basename(linkPath)];
  for (let hops = 0; pending.length > 0;) {
    const name = pending.shift() ?? '';
    if (name === '..') resolved = path.dirname(resolved);
    if (name === '' || name === '.' || name === '..') continue;
    const candidate = path.join(resolved, name);
    const link = await fs.promises.readlink(candidate).catch(() => null);
    if (link === null) {
      resolved = candidate;
      continue;
    }
    if (hops++ > 0 && !via.includes(candidate)) via.push(candidate);
    if (hops > MAX_LINK_HOPS) return { via, target: candidate };
    const { root } = path.parse(link);
    if (root) resolved = root;
    pending.unshift(...link.slice(root.length).split(/[\\/]/));
  }
  return { via, target: resolved };
}

/**
 * Records a symlink as followed, or as dangling when its target is missing
 * or cannot be resolved. Returns whether `entryPath` is a symlink.
 */
async function recordLink(
  coverage: TreeCoverage,
  entryPath: string
): Promise<boolean> {
  const link = await fs.promises.lstat(entryPath).catch((err: unknown) => {
    if (!isMissingPathError(err)) {
      logWarn('Cannot inspect entry during coverage', { cause: err });
    }
    return null;
  });
  if (!link?.isSymbolicLink()) return false;
  const { via, target } = await followLinks(entryPath);
  try {
    const [stats, realPath] = await Promise.all([
      fs.promises.stat(entryPath),
      fs.promises.realpath(entryPath),
    ]);
    coverage.links.push({
      path: entryPath,
      realPath,
      isDirectory: stats.isDirectory(),
      via,
    });
  } catch (err) {
    if (!isMissingPathError(err)) {
      logWarn('Cannot classify link during coverage', { cause: err });
    }
    coverage.dangling.push({ path: entryPath, target, via });
  }
  return true;
}
async function walkSkillDirectories(
  baseDir: string,
  visited: Set<string>,
  coverage?: TreeCoverage
): Promise<string[]> {
  coverage?.directories.push(baseDir);
  const entries = await readDirEntries(baseDir);
  const dirs = entries
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .sort((a, b) => a.name.localeCompare(b.name));
  const nested: string[][] = [];
  for (const dir of dirs) {
    const dirPath = path.join(baseDir, dir.name);
    const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
    if (coverage && dir.isSymbolicLink()) await recordLink(coverage, dirPath);
    let checked = await checkFileExists(promptFile);
    if (checked === true) {
      nested.push([dirPath]);
      if (coverage) {
        coverage.files.push(promptFile);
        // A linked prompt is replaced by rewriting the link in its directory.
        if (await recordLink(coverage, promptFile)) {
          coverage.directories.push(dirPath);
        }
      }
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
      nested.push(await walkSkillDirectories(dirPath, visited, coverage));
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

async function walkCommandFiles(
  baseDir: string,
  visited: Set<string>,
  coverage?: TreeCoverage
): Promise<string[]> {
  coverage?.directories.push(baseDir);
  const entries = (await readDirEntries(baseDir)).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const nested: string[][] = [];
  for (const entry of entries) {
    const fullPath = path.join(baseDir, entry.name);
    let reportedErrorCode: string | undefined;
    if (entry.isSymbolicLink()) {
      if (coverage) await recordLink(coverage, fullPath);
      const target = await checkFileExists(fullPath);
      if (target === true) {
        coverage?.files.push(fullPath);
        nested.push([fullPath]);
        continue;
      }
      reportedErrorCode = target === false ? undefined : target.errorCode;
    } else if (!entry.isDirectory()) {
      coverage?.files.push(fullPath);
      nested.push([fullPath]);
      continue;
    }
    if (
      (await canonicalPathIfUnvisited(fullPath, visited, reportedErrorCode)) !=
      null
    ) {
      nested.push(await walkCommandFiles(fullPath, visited, coverage));
    }
  }

  return nested.flat();
}

/**
 * Recursively find all command files under a base commands directory.
 * Descends into subdirectories to discover nested command files.
 * Tracks visited real paths to avoid infinite loops from symlink cycles.
 * Entries are walked one at a time in name order, so a directory reachable
 * through more than one path is always reported under the first of them,
 * whatever order the filesystem calls finish in.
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

/**
 * What a watcher must cover to notice every change `findSkillDirectories` and
 * `findCommandFiles` would see in the given trees. A tree that cannot be
 * walked is logged and contributes nothing; the others keep their coverage,
 * as owners load each tree on its own.
 */
export async function collectTreeCoverage(trees: {
  skills?: string;
  commands?: string;
}): Promise<TreeCoverage> {
  const coverage: TreeCoverage = {
    files: [],
    directories: [],
    links: [],
    dangling: [],
  };
  const walks = [
    [trees.skills, walkSkillDirectories],
    [trees.commands, walkCommandFiles],
  ] as const;
  for (const [baseDir, walk] of walks) {
    if (!baseDir) continue;
    try {
      // Recorded first, so a link whose target cannot be canonicalized is
      // still awaited.
      await recordLink(coverage, baseDir);
      const visited = await visitedFromBase(baseDir);
      if (visited != null) await walk(baseDir, visited, coverage);
    } catch (error) {
      logWarn('Skipping unresolvable tree during coverage', {
        path: baseDir,
        cause: error,
      });
    }
  }
  return coverage;
}
