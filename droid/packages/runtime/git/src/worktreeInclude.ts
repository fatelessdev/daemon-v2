import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { logInfo, logWarn } from '@factory/logging';

import { getErrorCode, getErrorName, getErrorOutput } from './worktree';

const execFileAsync = promisify(execFile);

/** Manifest of gitignored files to seed a fresh worktree with. */
const WORKTREE_INCLUDE_FILE_NAME = '.worktreeinclude';

const MAX_INCLUDE_FILE_BYTES = 65536;
const MAX_INCLUDE_ENTRIES = 500;

/**
 * Parse `.worktreeinclude` into repo-relative entries, dropping comments,
 * blank lines, and anything that could escape the repository.
 */
function parseIncludeEntries(raw: string, repoRoot: string): string[] {
  const entries: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) continue;
    if (entries.length >= MAX_INCLUDE_ENTRIES) {
      logWarn(
        '[Daemon] Worktree include ignoring entries beyond the supported limit',
        {
          count: MAX_INCLUDE_ENTRIES,
        }
      );
      break;
    }

    if (path.isAbsolute(entry) || entry.includes('\0')) {
      logWarn(
        '[Daemon] Worktree include skipping absolute or invalid entry path'
      );
      continue;
    }

    const resolved = path.resolve(repoRoot, entry);
    if (resolved === repoRoot || !resolved.startsWith(repoRoot + path.sep)) {
      logWarn(
        '[Daemon] Worktree include skipping entry that escapes the repository'
      );
      continue;
    }

    entries.push(path.relative(repoRoot, resolved));
  }
  return entries;
}

/**
 * Run `git check-ignore` over a set of entries, returning the matching ones,
 * or `null` when git refuses the invocation outright (e.g. a pathspec beyond
 * a symbolic link is a fatal error, not a non-match).
 */
async function runCheckIgnore(
  repoRoot: string,
  entries: string[]
): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['check-ignore', '--', ...entries],
      { cwd: repoRoot }
    );
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch (error) {
    // `git check-ignore` exits 1 when nothing matched, which is not a failure.
    const exitCode = getErrorCode(error);
    if (exitCode === 1) {
      return getErrorOutput(error, 'stdout').split(/\r?\n/).filter(Boolean);
    }
    logWarn('[Daemon] Worktree include failed to check ignore rules', {
      count: entries.length,
      code: exitCode,
      errorName: getErrorName(error),
    });
    return null;
  }
}

/**
 * Filter entries down to the ones git ignores in the source repository.
 * `git check-ignore` consults the index, so tracked paths are reported as
 * non-matching and get skipped along with paths no ignore rule covers.
 */
async function filterIgnoredEntries(
  repoRoot: string,
  entries: string[]
): Promise<string[]> {
  const batch = await runCheckIgnore(repoRoot, entries);
  if (batch !== null) return batch;

  // A fatal batch run means at least one entry git refuses to evaluate
  // (a pathspec beyond a symbolic link, typically). Retry one entry at a
  // time so a single such entry cannot cancel seeding of all the others.
  const ignored: string[] = [];
  for (const entry of entries) {
    const single = await runCheckIgnore(repoRoot, [entry]);
    if (single === null) {
      logWarn(
        '[Daemon] Worktree include skipping entry git refuses to evaluate'
      );
      continue;
    }
    ignored.push(...single);
  }
  return ignored;
}

/** Whether the real path `target` lies beneath the real path `root`. */
function resolvesInside(root: string, target: string): boolean {
  return target.startsWith(root + path.sep);
}

/**
 * Copy one entry into the worktree without clobbering anything that is
 * already there: existing files are left untouched, and directories are
 * merged file by file. `realRepoRoot` and `realWorktree` are the real paths
 * of `repoRoot` and `worktreePath`. A stop rejects with the signal's reason.
 */
async function copyEntry(
  {
    repoRoot,
    worktreePath,
    realRepoRoot,
    realWorktree,
  }: {
    repoRoot: string;
    worktreePath: string;
    realRepoRoot: string;
    realWorktree: string;
  },
  entry: string,
  signal?: AbortSignal
): Promise<boolean> {
  const source = path.join(repoRoot, entry);
  const destination = path.join(worktreePath, entry);

  try {
    const stats = fs.lstatSync(source);
    if (!stats.isFile() && !stats.isDirectory()) {
      logWarn(
        '[Daemon] Worktree include skipping entry that is not a file or directory'
      );
      return false;
    }

    // `parseIncludeEntries` only rejects lexical escapes, and the kernel
    // still dereferences symlinks in intermediate path components, so an
    // entry beneath a committed symlink can resolve outside the repository
    // (e.g. `vendorlink/id_rsa` with `vendorlink -> ~/.ssh`). git itself
    // refuses pathspecs beyond a symlink in `check-ignore`, but that is
    // git's implementation detail; enforce the containment here too rather
    // than copy content whose real location is outside the repository.
    if (!resolvesInside(realRepoRoot, fs.realpathSync(source))) {
      logWarn(
        '[Daemon] Worktree include skipping entry resolving outside the repository'
      );
      return false;
    }
    // The checkout's own symlinks are dereferenced the same way, so the
    // deepest part of the destination that exists must resolve inside the
    // worktree before anything is created or copied beneath it.
    let existing = destination;
    while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
      existing = path.dirname(existing);
    }
    const realExisting = fs.realpathSync(existing);
    if (
      realExisting !== realWorktree &&
      !resolvesInside(realWorktree, realExisting)
    ) {
      logWarn(
        '[Daemon] Worktree include skipping entry resolving outside the worktree'
      );
      return false;
    }

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    await fs.promises.cp(source, destination, {
      errorOnExist: false,
      force: false,
      recursive: true,
      // A gitignored directory can contain symlinks pointing anywhere on
      // the machine (`fs.cp` copies links, not their content); never
      // reproduce a link in the seeded checkout. The filter runs before each
      // file, so it is also where a stop interrupts a large directory.
      filter: (src) => {
        signal?.throwIfAborted();
        return !fs.lstatSync(src).isSymbolicLink();
      },
    });
    return true;
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      logWarn('[Daemon] Worktree include skipping entry that does not exist');
      return false;
    }
    logWarn('[Daemon] Worktree include failed to copy entry into worktree', {
      code,
      errorName: getErrorName(error),
    });
    return false;
  }
}

/**
 * Seed a freshly created worktree with the gitignored files listed in the
 * originating repository's `.worktreeinclude`.
 *
 * Entries that git does not ignore are skipped, and existing files in the
 * worktree are never overwritten. Failures are logged and swallowed: a
 * worktree that is missing local conveniences is still usable. A stop is not
 * a failure: a stop that lands before the copy finishes rejects it with the
 * signal's reason.
 */
export async function copyWorktreeIncludes(
  repoRoot: string,
  worktreePath: string,
  signal?: AbortSignal
): Promise<void> {
  const manifestPath = path.join(repoRoot, WORKTREE_INCLUDE_FILE_NAME);

  let raw: string;
  try {
    // lstat, not stat: a repo could commit `.worktreeinclude` as a symlink to
    // a sensitive host file, and following it would read that file's contents.
    const stats = fs.lstatSync(manifestPath);
    if (!stats.isFile()) return;
    if (stats.size > MAX_INCLUDE_FILE_BYTES) {
      logWarn('[Daemon] Worktree include manifest is too large; skipping', {
        count: stats.size,
      });
      return;
    }
    raw = fs.readFileSync(manifestPath, 'utf-8');
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logWarn('[Daemon] Worktree include failed to read manifest', {
        code,
        errorName: getErrorName(error),
      });
    }
    return;
  }

  const entries = parseIncludeEntries(raw, repoRoot);
  if (entries.length === 0) return;

  const ignoredEntries = await filterIgnoredEntries(repoRoot, entries);
  const skipped = entries.filter((entry) => !ignoredEntries.includes(entry));
  if (skipped.length > 0) {
    // Entry names are repo-authored content; only the count is logged.
    logWarn(
      '[Daemon] Worktree include skipping entries that git does not ignore',
      {
        count: skipped.length,
      }
    );
  }

  let roots: Parameters<typeof copyEntry>[0];
  try {
    roots = {
      repoRoot,
      worktreePath,
      realRepoRoot: fs.realpathSync(repoRoot),
      realWorktree: fs.realpathSync(worktreePath),
    };
  } catch (error) {
    logWarn('[Daemon] Worktree include failed to resolve the checkouts', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return;
  }
  let copied = 0;
  for (const entry of ignoredEntries) {
    signal?.throwIfAborted();
    if (await copyEntry(roots, entry, signal)) copied++;
  }
  // `fs.cp` takes no signal, so a stop that lands while the last copy runs
  // lets that copy finish; it must still fail the seed.
  signal?.throwIfAborted();

  if (copied > 0) {
    logInfo(
      '[Daemon] Worktree include seeded the worktree from .worktreeinclude',
      {
        count: copied,
      }
    );
  }
}
