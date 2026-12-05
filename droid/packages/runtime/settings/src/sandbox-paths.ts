/**
 * Sandbox path resolution utilities that require Node.js modules (os, path).
 *
 * Separated from sandbox.ts to avoid pulling Node.js imports into browser
 * bundles (Vite) via the barrel index.
 */
import { realpathSync } from 'fs';
import { resolve, dirname, basename } from 'path';

import { logWarn } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors';

import { expandTilde } from '../../shell/src';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';

import type { SandboxFilesystemSettings } from '@factory/common/settings';

// =============================================================================
// Path Prefix Resolution
// =============================================================================

/**
 * Resolve a sandbox path using standard Unix conventions:
 *   /   → absolute path (kept as-is)
 *   ~/  → home-relative
 *   ./  or bare → CWD-relative
 *
 * After prefix expansion, symlinks are resolved so that config paths
 * match runtime-resolved file paths (e.g. /tmp → /private/tmp on macOS).
 */
export function resolveSandboxPath(opts: {
  rawPath: string;
  cwd?: string;
}): string {
  const effectiveCwd = opts.cwd ?? process.cwd();

  // expandTilde is a no-op for inputs that don't start with `~` (or `~\`
  // on Windows), and `resolve(cwd, abs)` returns `abs` unchanged when the
  // expanded value is already absolute. So a single composition handles
  // all three cases (`/abs`, `~/...`, and CWD-relative) without explicit
  // prefix branching.
  const absolute = resolve(effectiveCwd, expandTilde(opts.rawPath));

  // Resolve symlinks so config paths match runtime-resolved paths. The
  // errors name the path, which is the user's, so only their kind is logged.
  try {
    return realpathSync(absolute);
  } catch (error) {
    logWarn('Failed to resolve symlink for sandbox path', {
      reason: getErrorKind(error),
    });
    try {
      return resolve(realpathSync(dirname(absolute)), basename(absolute));
    } catch (parentError) {
      logWarn('Failed to resolve parent directory for sandbox path', {
        reason: getErrorKind(parentError),
      });
      return absolute;
    }
  }
}

/**
 * Check if a file path matches a deny/allow entry (exact match or subtree).
 * Both paths should already be resolved via resolveSandboxPath.
 */
export function isPathUnderEntry(
  filePath: string,
  resolvedEntry: string
): boolean {
  return isPathEqualOrDescendant(filePath, resolvedEntry);
}

/**
 * Resolve all path arrays in a SandboxFilesystemSettings object.
 */
export function resolveFilesystemPaths(
  filesystem: SandboxFilesystemSettings | undefined,
  cwd?: string
): SandboxFilesystemSettings | undefined {
  if (!filesystem) return undefined;

  const resolvePaths = (paths: string[] | undefined): string[] | undefined => {
    if (!paths) return undefined;
    return paths.map((p) => resolveSandboxPath({ rawPath: p, cwd }));
  };

  return {
    allowWrite: resolvePaths(filesystem.allowWrite),
    allowRead: resolvePaths(filesystem.allowRead),
    denyWrite: resolvePaths(filesystem.denyWrite),
    denyRead: resolvePaths(filesystem.denyRead),
  };
}
