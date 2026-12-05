import * as fs from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { MAX_SYMLINK_HOPS } from './constants';

/**
 * Expands a leading current-user tilde in a filesystem path. `home` is the
 * directory `~` stands for, `os.homedir()` unless given; Electron's main
 * process passes `app.getPath('home')`, which on Windows keeps a non-ASCII
 * user name that `os.homedir()` can return with its characters replaced.
 */
export function expandTilde(filepath: string, home?: string): string {
  if (!filepath) return filepath;
  if (filepath === '~') return home ?? homedir();
  if (filepath.startsWith('~/') || filepath.startsWith('~\\')) {
    return path.join(home ?? homedir(), filepath.slice(2));
  }
  return filepath;
}

/**
 * `filepath` as an absolute, normalized path: a leading `~` expanded and a
 * relative path resolved against `workingDirectory`.
 */
export function resolveUserPath(
  filepath: string,
  workingDirectory: string
): string {
  const expanded = expandTilde(filepath);
  return path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(workingDirectory, expanded);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * `target` with its deepest existing ancestor resolved by `resolve`
 * (`fs.realpathSync` by default), keeping the segments that do not exist
 * yet. `undefined` when an ancestor cannot be resolved for another reason
 * than being absent (an unreadable directory, a symlink loop), which is
 * logged by its code so a caller can refuse or fall back knowingly.
 */
export function resolveExistingAncestors(
  target: string,
  resolve: (filePath: string) => string = fs.realpathSync
): string | undefined {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(resolve(current), ...missing);
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        logWarn('Cannot resolve the existing ancestors of a path', { code });
        return undefined;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * The real path that writing `filePath` creates or modifies: symlinks in its
 * existing ancestors and a symlink at the path itself, dangling or not, are
 * followed. Returns `undefined` when the path cannot be resolved (a symlink
 * loop, a chain longer than the kernel follows, an unreadable ancestor), so
 * write guards can refuse it instead of checking the unresolved path.
 */
export function resolveWriteTarget(filePath: string): string | undefined {
  let target = path.resolve(filePath);
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    const parent = resolveExistingAncestors(path.dirname(target));
    if (parent === undefined) return undefined;
    const candidate = path.join(parent, path.basename(target));
    try {
      if (!fs.lstatSync(candidate).isSymbolicLink()) return candidate;
      target = path.resolve(parent, fs.readlinkSync(candidate));
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return candidate;
      logWarn('Cannot read a symlink of a write target', { code });
      return undefined;
    }
  }
  return undefined;
}

/**
 * `fs.promises.realpath`, except for POSIX paths containing a literal
 * backslash: Bun 1.4.3 reports ENOENT for those, so they are resolved one
 * segment at a time with `lstat` and `readlink`.
 */
export async function resolveRealPath(filePath: string): Promise<string> {
  if (process.platform === 'win32' || !filePath.includes('\\')) {
    return fs.promises.realpath(filePath);
  }
  // `..` must stay until the segments before it are resolved, because a
  // symlink changes which directory it names; path.resolve would drop it.
  const absolute = path.isAbsolute(filePath)
    ? filePath
    : `${process.cwd()}/${filePath}`;
  const pending = absolute.split('/').filter(Boolean);
  let resolved = '/';
  let hops = 0;
  for (
    let segment = pending.shift();
    segment !== undefined;
    segment = pending.shift()
  ) {
    if (segment === '.') continue;
    if (segment === '..') {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, segment);
    if (!(await fs.promises.lstat(candidate)).isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    if (++hops > MAX_SYMLINK_HOPS) {
      throw new MetaError('Too many symbolic links while resolving a path');
    }
    const link = await fs.promises.readlink(candidate);
    if (path.isAbsolute(link)) resolved = '/';
    pending.unshift(...link.split('/').filter(Boolean));
  }
  return resolved;
}
