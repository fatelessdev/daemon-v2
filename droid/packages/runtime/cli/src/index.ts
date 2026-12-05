import fs, { existsSync } from 'fs';
import path from 'path';

import shellquote from 'shell-quote';

import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { DroidCommandSource } from './enums';
import { getFactoryHome } from './home';

import type {
  DroidCommand,
  ResolvedDroidCommand,
  ScriptLogDirectory,
} from './types';

export {
  combineTrustedCertificates,
  parseCertificates,
  parseExtraCaCertsValue,
  readExtraCaCertificates,
} from './certificates';
export { EXTRA_CA_ENV_VARS } from './constants';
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

// PowerShell reads the typographic single quotes as `'` too, so those are
// doubled as well.
function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
}

/**
 * `command` as text for an agent to run in its Execute tool, which uses
 * PowerShell on Windows and a POSIX shell elsewhere. PowerShell reads a line
 * that starts with a quoted path as a string, so it needs the call operator.
 */
export function formatDroidCommandForShell(command: DroidCommand): string {
  const argv = [command.execPath, ...command.prefixArgs];
  if (process.platform !== 'win32') return shellquote.quote(argv);
  return `& ${argv.map(quotePowerShellLiteral).join(' ')}`;
}

interface ScriptLogFile {
  filePath: string;
  size: number;
  mtimeMs: number;
}

/** Stat one log; a log another prune removed since the readdir is absent, not an error. */
async function statScriptLog(
  filePath: string,
  readStat: (target: string) => Promise<fs.Stats>
): Promise<fs.Stats | undefined> {
  try {
    return await readStat(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function listScriptLogs(
  directory: string,
  keep?: string,
  readStat: (filePath: string) => Promise<fs.Stats> = fs.promises.stat
): Promise<ScriptLogFile[]> {
  const names = await fs.promises.readdir(directory);
  const files = await Promise.all(
    names.map(async (name) => {
      const filePath = path.join(directory, name);
      if (filePath === keep) return [];
      const stat = await statScriptLog(filePath, readStat);
      return stat?.isFile()
        ? [{ filePath, size: stat.size, mtimeMs: stat.mtimeMs }]
        : [];
    })
  );
  return files.flat();
}

/** Whether this unlink removed the log or another prune had already removed it. */
type ScriptLogUnlink = 'removed' | 'already-absent';

async function unlinkScriptLog(filePath: string): Promise<ScriptLogUnlink> {
  try {
    await fs.promises.unlink(filePath);
    return 'removed';
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return 'already-absent';
    throw error;
  }
}

/**
 * Keep newest logs within the writer's budget; return unprotected bytes retained.
 * Protection is read once per run of decisions and again after each awaited
 * removal, the only point where another Script can come to name a log.
 */
export async function pruneScriptLogs({
  directory,
  protection,
  keep,
  maxBytes,
}: ScriptLogDirectory & { keep: string; maxBytes: number }): Promise<number> {
  const files = await listScriptLogs(directory, keep);
  files.sort((left, right) => right.mtimeMs - left.mtimeMs);
  let snapshot: ReturnType<typeof protection> | undefined;
  const isProtected = (filePath: string) => {
    snapshot ??= protection();
    return snapshot(filePath);
  };
  const protectedBytes = files.reduce(
    (total, file) => (isProtected(file.filePath) ? total + file.size : total),
    0
  );
  let removableBytes = 0;
  for (const file of files) {
    if (isProtected(file.filePath)) continue;
    if (protectedBytes + removableBytes + file.size <= maxBytes) {
      removableBytes += file.size;
    } else {
      await unlinkScriptLog(file.filePath);
      snapshot = undefined;
    }
  }
  return removableBytes;
}

/** Re-stat and re-read protection right before unlinking: both may have changed since the scan. */
async function expireScriptLog(
  filePath: string,
  before: number,
  protection: ScriptLogDirectory['protection']
): Promise<number> {
  const stat = await statScriptLog(filePath, fs.promises.lstat);
  if (!stat?.isFile() || stat.mtimeMs >= before || protection()(filePath)) {
    return 0;
  }
  // Bytes another prune freed are not this pass's to report.
  return (await unlinkScriptLog(filePath)) === 'removed' ? stat.size : 0;
}

/**
 * Expire old inactive logs without creating files; return estimated bytes unlinked.
 * Protection is read once per run of decisions and dropped after each awaited
 * expiry, which re-reads it itself between its stat and its unlink.
 */
export async function expireScriptLogs({
  directory,
  protection,
  before,
}: ScriptLogDirectory & { before: number }): Promise<number> {
  if (!(await fs.promises.lstat(directory)).isDirectory()) return 0;
  const files = await listScriptLogs(directory, undefined, fs.promises.lstat);
  files.sort(
    (left, right) =>
      left.mtimeMs - right.mtimeMs ||
      left.filePath.localeCompare(right.filePath)
  );
  let snapshot: ReturnType<typeof protection> | undefined;
  const isProtected = (filePath: string) => {
    snapshot ??= protection();
    return snapshot(filePath);
  };
  let reclaimedBytes = 0;
  for (const file of files) {
    if (
      !file.filePath.endsWith('.log') ||
      file.mtimeMs >= before ||
      isProtected(file.filePath)
    )
      continue;
    reclaimedBytes += await expireScriptLog(file.filePath, before, protection);
    snapshot = undefined;
  }
  return reclaimedBytes;
}
