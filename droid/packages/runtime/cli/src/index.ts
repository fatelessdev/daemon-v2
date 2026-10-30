import { existsSync } from 'fs';
import path from 'path';

import { getFactoryDirName } from '@factory/utils/environment';

import { DroidCommandSource } from './enums';
import { getFactoryHome } from './home';

import type { DroidCommand, ResolvedDroidCommand } from './types';

export { getFactoryHomeOverride } from './environment';
export { getFactoryHome } from './home';

const LEGACY_FACTORY_CA_BUNDLE_FILE_NAME = 'factory-cli-certs.pem';
const FACTORY_CHILD_CA_BUNDLE_FILE_NAME = 'factory-cli-child-certs.pem';

/**
 * Returns FACTORY_DROID_BINARY and whether it points at an existing file, or
 * `undefined` when it is unset or empty. A path that no longer exists (e.g. a
 * preserved-binary tmp dir that was cleaned up or swept by the OS) is
 * ignored, and callers fall back to their default resolution logic.
 */
function getFactoryDroidBinaryOverride():
  | { path: string; exists: boolean }
  | undefined {
  // eslint-disable-next-line factory/no-direct-process-env -- PLT-76: migrated from file-level disable
  const binary = process.env.FACTORY_DROID_BINARY;
  if (!binary) {
    return undefined;
  }
  return { path: binary, exists: existsSync(binary) };
}

function getFactoryCaBundlePath(
  fileName:
    | typeof LEGACY_FACTORY_CA_BUNDLE_FILE_NAME
    | typeof FACTORY_CHILD_CA_BUNDLE_FILE_NAME
): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'cache',
    'certs',
    fileName
  );
}

/** Returns the legacy recursive CA-bundle path for startup cleanup. */
export function getLegacyFactoryCaBundlePath(): string {
  return getFactoryCaBundlePath(LEGACY_FACTORY_CA_BUNDLE_FILE_NAME);
}

/** Returns the bounded CA-bundle path shared with generic tool children. */
export function getFactoryChildCaBundlePath(): string {
  return getFactoryCaBundlePath(FACTORY_CHILD_CA_BUNDLE_FILE_NAME);
}

/**
 * Adds bounded Factory CA trust to a generic tool child unless the caller
 * supplied an explicit Node CA configuration. Returns a cloned environment.
 */
export function addFactoryChildCaBundleToEnv(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const childEnv = { ...env };
  if (childEnv.NODE_EXTRA_CA_CERTS !== undefined) {
    return childEnv;
  }

  childEnv.NODE_USE_SYSTEM_CA ??= '1';
  const childBundlePath = getFactoryChildCaBundlePath();
  if (existsSync(childBundlePath)) {
    childEnv.NODE_EXTRA_CA_CERTS = childBundlePath;
  }
  return childEnv;
}

/**
 * Removes Factory-managed CA bundle paths before spawning another Droid while
 * preserving user-provided paths and direct PEM content. Returns a clone.
 */
export function stripFactoryCaBundlesFromEnv(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const sanitized = { ...env };
  const value = sanitized.NODE_EXTRA_CA_CERTS;
  if (!value || value.includes('-----BEGIN CERTIFICATE-----')) {
    return sanitized;
  }

  const generatedBundlePaths = new Set(
    [getLegacyFactoryCaBundlePath(), getFactoryChildCaBundlePath()].map(
      (bundlePath) => path.resolve(bundlePath)
    )
  );
  const retainedPaths = value
    .split(path.delimiter)
    .filter(Boolean)
    .filter((candidate) => !generatedBundlePaths.has(path.resolve(candidate)));

  if (retainedPaths.length === 0) {
    delete sanitized.NODE_EXTRA_CA_CERTS;
  } else {
    sanitized.NODE_EXTRA_CA_CERTS = retainedPaths.join(path.delimiter);
  }
  return sanitized;
}

export { DroidCommandSource } from './enums';
export type { DroidCommand, ResolvedDroidCommand } from './types';

/**
 * Returns whether a path points into Bun's embedded virtual filesystem.
 */
export function isBunVirtualFilesystemPath(filePath: string): boolean {
  return filePath.startsWith('/$bunfs/') || /^[A-Z]:\/~BUN\//i.test(filePath);
}

/** resolveDroidCommand(), plus why it picked that command. */
export function resolveDroidCommandWithSource(
  isDevelopment: boolean
): ResolvedDroidCommand {
  const override = getFactoryDroidBinaryOverride();

  if (override?.exists) {
    return {
      command: { execPath: override.path, prefixArgs: [] },
      source: DroidCommandSource.Override,
      override,
    };
  }

  const execName = path.basename(process.execPath);

  if (execName.includes('droid')) {
    return {
      command: { execPath: process.execPath, prefixArgs: [] },
      source: DroidCommandSource.RunningBinary,
      override,
    };
  }

  // Running from source via bun -- resolve the entry point from the current
  // checkout so child processes use the same source tree as the parent.
  if (isDevelopment && process.argv[1]) {
    return {
      command: { execPath: process.execPath, prefixArgs: [process.argv[1]] },
      source: DroidCommandSource.DevSource,
      override,
    };
  }

  return {
    command: {
      execPath: isDevelopment ? 'droid-dev' : 'droid',
      prefixArgs: [],
    },
    source: DroidCommandSource.Path,
    override,
  };
}

/**
 * Resolves the command every internal self-invocation (sessions, exec runner,
 * SSH proxy, statusline probe) uses to run this same droid implementation.
 *
 * 1. FACTORY_DROID_BINARY, when it points at an existing file (the updater's
 *    preserved binary). A preserved tmp path can disappear mid-session, so a
 *    missing file falls through.
 * 2. The running droid binary.
 * 3. From source in development: the runtime plus this checkout's entry
 *    point, so children stay on the parent's worktree and inherit its env.
 *    Re-entering a PATH wrapper instead would re-resolve the checkout from
 *    the child's cwd.
 * 4. Otherwise the bare `droid-dev` / `droid` command.
 */
export function resolveDroidCommand(isDevelopment: boolean): DroidCommand {
  return resolveDroidCommandWithSource(isDevelopment).command;
}
