import {
  access,
  constants as fsConstants,
  realpath,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import { InvalidSessionCwdError } from '@factory/droid-sdk';
import { InvalidCwdReason } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { expandTilde } from '@factory/runtime/shell';
import { isErrnoException } from '@factory/utils/errors';

import type { ValidateWorkingDirectoryResult } from '@factory/droid-sdk-core/protocol/droid';
import type { Stats } from 'node:fs';
/**
 * Trim, expand `~`, and normalize a user-provided working directory path
 * into an absolute filesystem path.
 *
 * Does NOT touch the filesystem. Pair with `validateWorkingDirectory` when
 * existence/permission checks are also required.
 */
export function resolveWorkingDirectory(input: string): string {
  return path.resolve(expandTilde(input.trim()));
}

/**
 * Resolve an optional base path to an absolute filesystem path, falling back
 * to `process.cwd()` when the input is missing/empty. Centralizes the
 * `basePath ? resolveWorkingDirectory(basePath) : process.cwd()` pattern
 * used by many daemon request handlers.
 */
export function resolveBasePathOrCwd(basePath: string | undefined): string {
  return basePath ? resolveWorkingDirectory(basePath) : process.cwd();
}

/**
 * Throw `InvalidSessionCwdError` for `cwd` unless `fsPath`, the path checked
 * on disk, names an existing directory.
 *
 * Only a missing path (`ENOENT`) carries `InvalidCwdReason.NotFound`, the
 * reason clients read to tell the user that the session's folder is gone.
 * Every daemon check of a session's folder classifies through here, so they
 * all report that reason the same way.
 */
async function assertExistingDirectory(
  cwd: string,
  fsPath: string
): Promise<void> {
  let stats: Stats;
  try {
    stats = await stat(fsPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      throw new InvalidSessionCwdError(
        cwd,
        'Invalid cwd: directory not found',
        { cause: error, reason: InvalidCwdReason.NotFound }
      );
    }
    throw new InvalidSessionCwdError(cwd, 'Invalid cwd: cannot access path', {
      cause: error,
    });
  }
  if (!stats.isDirectory()) {
    throw new InvalidSessionCwdError(
      cwd,
      'Invalid cwd: path is not a directory'
    );
  }
}

/**
 * Resolve `cwd` like `resolveWorkingDirectory` and throw
 * `InvalidSessionCwdError` unless it names an existing directory.
 */
export async function resolveExistingWorkingDirectory(
  cwd: string
): Promise<string> {
  const resolvedPath = resolveWorkingDirectory(cwd);
  await assertExistingDirectory(cwd, resolvedPath);
  return resolvedPath;
}

/**
 * Throw `InvalidSessionCwdError` unless a session's stored folder is still an
 * existing directory. It checks the folder the session's Droid is spawned in,
 * which `buildAgentLaunch` derives with `expandTilde` alone: a transcript can
 * store `~/...`, and, unlike {@link resolveExistingWorkingDirectory}, the name
 * is not trimmed, since a folder's name can end in whitespace.
 */
export async function assertSessionCwdUsable(cwd: string): Promise<void> {
  await assertExistingDirectory(cwd, expandTilde(cwd));
}

/**
 * Validates that a working directory path exists, is accessible, and is a
 * directory. Handles path expansion (~), normalization, and symlink
 * resolution so that two paths pointing at the same physical directory
 * (e.g. via a symlinked alias) yield the same `resolvedPath` — useful for
 * preventing duplicate "project" entries in persistence.
 *
 * @param workingDirectory - The directory path to validate
 * @returns Result object with `isValid`, optional `error`, and (on success)
 *   the canonical absolute path as `resolvedPath` (symlinks resolved).
 */
export async function validateWorkingDirectory(
  workingDirectory: string
): Promise<ValidateWorkingDirectoryResult> {
  try {
    const trimmedPath = workingDirectory.trim();

    if (trimmedPath.length === 0) {
      return {
        isValid: false,
        error: 'Directory path is empty',
      };
    }

    const normalizedPath = resolveWorkingDirectory(trimmedPath);

    // Check if path is accessible
    await access(normalizedPath, fsConstants.R_OK);

    // Resolve symlinks to the canonical path. This dedupes aliases like
    // `/Users/me/projects/foo` vs `/Users/me/symlink/foo` and macOS
    // `/tmp` vs `/private/tmp`.
    const canonicalPath = await realpath(normalizedPath);

    // Check if path is a directory (after symlink resolution)
    const stats = await stat(canonicalPath);
    if (!stats.isDirectory()) {
      return {
        isValid: false,
        error: 'Path is not a directory',
      };
    }

    return {
      isValid: true,
      resolvedPath: canonicalPath,
    };
  } catch (error) {
    logWarn('[Daemon] Working directory validation failed', { cause: error });
    if (isErrnoException(error)) {
      if (error.code === 'ENOENT') {
        return {
          isValid: false,
          error: 'Directory not found',
        };
      }
      if (error.code === 'EACCES') {
        return {
          isValid: false,
          error: 'Permission denied',
        };
      }
    }
    if (error instanceof Error) {
      return {
        isValid: false,
        error: error.message || 'Unknown error',
      };
    }

    return {
      isValid: false,
      error: 'Failed to validate directory',
    };
  }
}
