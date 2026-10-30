import * as fsSync from 'node:fs';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { MetaError } from '@factory/common/errors';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors';

import { ConfigSyncError } from './errors';
import { FileLockTimeoutError } from '../../../auth/src/storage/common/errors';
import { withFileLock } from '../../../auth/src/storage/common/fileLock';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';
import { writeSettingsFile } from '../userSettingsFiles';

import type { ConfigCapturedFile, ConfigFileRead } from './types';
import type { Stats } from 'node:fs';
import type { z } from 'zod';

function assertRegularDirectory(stat: Stats): void {
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new ConfigSyncError(
      'Configuration sync requires regular directories',
      ConfigSyncFailureReason.UnsafePath
    );
}

/** Reject symlinks, including ancestors, before accessing local sync storage. */
export async function assertConfigDirectory(
  directory: string,
  allowMissing = false
): Promise<void> {
  if (!path.isAbsolute(directory)) {
    throw new ConfigSyncError(
      'Configuration sync requires an absolute directory',
      ConfigSyncFailureReason.InvalidInput
    );
  }
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  let current = root;
  try {
    for (const segment of path
      .relative(root, resolved)
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, segment);
      const stat = await fs.lstat(current);
      assertRegularDirectory(stat);
    }
  } catch (error) {
    if (allowMissing && getErrorCode(error) === 'ENOENT') return;
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration sync requires readable regular directories',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

async function createConfigDirectorySegment(directory: string): Promise<void> {
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') return;
    throw error;
  }
}

/** Create private operational directories without following an existing directory symlink. */
export async function createConfigDirectory(
  directory: string,
  signal?: AbortSignal
): Promise<void> {
  if (!path.isAbsolute(directory))
    throw new ConfigSyncError(
      'Configuration storage requires an absolute path',
      ConfigSyncFailureReason.InvalidInput
    );
  const root = path.parse(directory).root;
  let current = root;
  try {
    for (const segment of path
      .relative(root, path.resolve(directory))
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, segment);
      signal?.throwIfAborted();
      await createConfigDirectorySegment(current);
      const pending = fs.lstat(current);
      const stat = await (signal
        ? waitForCloudOperation(pending, signal)
        : pending);
      assertRegularDirectory(stat);
    }
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration storage could not be initialized',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

/** Serialize validated local records under the same byte budget used by their reader. */
export function serializeConfigDocument(
  document: object,
  maxBytes: number
): string {
  const content = `${JSON.stringify(document)}\n`;
  if (Buffer.byteLength(content) > maxBytes)
    throw new ConfigSyncError(
      'Configuration record exceeds the local storage limit',
      ConfigSyncFailureReason.InvalidInput
    );
  return content;
}

function sameFile(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.mode === right.mode
  );
}

/** Observe discovery inputs before their asynchronous readers run; check again without yielding at commit. */
export function observeConfigInputs(
  files: readonly string[],
  entryDirs: readonly string[] = []
): () => void {
  const fingerprint = (file: string): string => {
    try {
      const stat = fsSync.lstatSync(file, { bigint: true });
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
        throw new ConfigSyncError(
          'Configuration discovery requires regular inputs',
          ConfigSyncFailureReason.UnsafePath
        );
      return [
        fsSync.realpathSync(file),
        stat.dev,
        stat.ino,
        stat.mode,
        stat.size,
        stat.mtimeNs,
        stat.ctimeNs,
      ].join(':');
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return 'missing';
      if (error instanceof ConfigSyncError) throw error;
      throw new ConfigSyncError(
        'Configuration discovery inputs could not be checked',
        ConfigSyncFailureReason.StorageUnavailable
      );
    }
  };
  const observe = () => {
    try {
      return JSON.stringify([
        files.map(fingerprint),
        entryDirs.map((directory) => {
          const identity = fingerprint(directory);
          if (identity === 'missing') return [identity];
          return [
            identity,
            fsSync
              .readdirSync(directory)
              .sort()
              .map((name) => [name, fingerprint(path.join(directory, name))]),
          ];
        }),
      ]);
    } catch (error) {
      if (error instanceof ConfigSyncError) throw error;
      throw new ConfigSyncError(
        'Configuration discovery inputs could not be checked',
        ConfigSyncFailureReason.StorageUnavailable
      );
    }
  };
  // A broken synthetic source must not block unrelated file-backed items.
  let before: string;
  try {
    before = observe();
  } catch (error) {
    logWarn('Configuration discovery input check is unavailable', {
      reason:
        error instanceof ConfigSyncError
          ? error.reason
          : ConfigSyncFailureReason.StorageUnavailable,
    });
    return () => {
      throw error;
    };
  }
  return () => {
    if (observe() !== before)
      throw new ConfigSyncError(
        'Configuration source changed during reconciliation',
        ConfigSyncFailureReason.LocalChanged
      );
  };
}

function configReadPath(rootPath: string, relativePath: string): string {
  const segments = relativePath.split('/');
  if (
    !path.isAbsolute(rootPath) ||
    !relativePath ||
    /[\\\0]/.test(relativePath) ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  )
    throw new ConfigSyncError(
      'Invalid configuration capture path',
      ConfigSyncFailureReason.InvalidInput
    );
  return path.join(rootPath, ...segments);
}

function assertReadableFile(stat: Stats, maxBytes: number): void {
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.size > maxBytes
  )
    throw new ConfigSyncError(
      'Configuration sync requires a bounded regular file',
      ConfigSyncFailureReason.UnsafePath
    );
}

function assertStableFile(before: Stats, current: Stats): void {
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.nlink !== 1 ||
    !sameFile(before, current)
  )
    throw new ConfigSyncError(
      'Configuration file changed during capture',
      ConfigSyncFailureReason.LocalChanged
    );
}

function capturedFile(
  bytes: Buffer,
  length: number,
  before: Stats
): ConfigCapturedFile {
  if (length !== before.size)
    throw new ConfigSyncError(
      'Configuration file changed during capture',
      ConfigSyncFailureReason.LocalChanged
    );
  return {
    bytes: bytes.subarray(0, length),
    isExecutable: [0, 3, 6].some(
      (shift) => Math.floor(before.mode / 2 ** shift) % 2 === 1
    ),
  };
}

function assertConfigDirectorySync(directory: string): void {
  if (!path.isAbsolute(directory))
    throw new ConfigSyncError(
      'Configuration sync requires an absolute directory',
      ConfigSyncFailureReason.InvalidInput
    );
  const root = path.parse(directory).root;
  let ancestor = root;
  for (const segment of path
    .relative(root, directory)
    .split(path.sep)
    .filter(Boolean)) {
    ancestor = path.join(ancestor, segment);
    assertRegularDirectory(fsSync.lstatSync(ancestor));
  }
}

/** Bounded directory enumeration for capture and synchronous final publication checks. */
export function readConfigDirectorySync(options: {
  directory: string;
  maxEntries: number;
}): fsSync.Dirent[] {
  const { directory, maxEntries } = options;
  try {
    assertConfigDirectorySync(directory);
    const before = fsSync.lstatSync(directory);
    const handle = fsSync.opendirSync(directory);
    try {
      const entries: fsSync.Dirent[] = [];
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (entries.length >= maxEntries)
          throw new ConfigSyncError(
            'Configuration capture exceeds the directory entry limit',
            ConfigSyncFailureReason.UnsafePath
          );
        entries.push(entry);
      }
      assertConfigDirectorySync(directory);
      if (!sameFile(before, fsSync.lstatSync(directory)))
        throw new ConfigSyncError(
          'Configuration directory changed during capture',
          ConfigSyncFailureReason.LocalChanged
        );
      return entries;
    } finally {
      handle.closeSync();
    }
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration sync could not safely read a local directory',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

/** Final bounded read for commit guards, with no event-loop yield before the caller's commit. */
export function readConfigFileSync({
  rootPath,
  relativePath,
  maxBytes,
  allowMissing = false,
}: ConfigFileRead): ConfigCapturedFile | undefined {
  try {
    const filePath = configReadPath(rootPath, relativePath);
    try {
      assertConfigDirectorySync(path.dirname(filePath));
    } catch (error) {
      if (allowMissing && getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    let before: Stats;
    try {
      before = fsSync.lstatSync(filePath);
    } catch (error) {
      if (allowMissing && getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    assertReadableFile(before, maxBytes);
    const fd = fsSync.openSync(
      filePath,
      constants.O_RDONLY +
        (constants.O_NOFOLLOW ?? 0) +
        (constants.O_NONBLOCK ?? 0)
    );
    try {
      const opened = fsSync.fstatSync(fd);
      assertStableFile(before, opened);
      const bytes = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = fsSync.readSync(
          fd,
          bytes,
          length,
          bytes.length - length,
          length
        );
        if (read === 0) break;
        length += read;
      }
      const after = fsSync.fstatSync(fd);
      const current = fsSync.lstatSync(filePath);
      assertStableFile(before, after);
      assertStableFile(before, current);
      return capturedFile(bytes, length, before);
    } finally {
      fsSync.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration sync could not safely read a local file',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

/**
 * Bounded, no-follow capture. Recheck the open descriptor and pathname so a
 * changing file fails instead of publishing a truncated or mixed snapshot.
 */
export async function readConfigFile({
  rootPath,
  relativePath,
  maxBytes,
  allowMissing = false,
}: ConfigFileRead): Promise<ConfigCapturedFile | undefined> {
  try {
    const filePath = configReadPath(rootPath, relativePath);
    await assertConfigDirectory(rootPath, allowMissing);
    await assertConfigDirectory(path.dirname(filePath), allowMissing);
    let before: Stats;
    try {
      before = await fs.lstat(filePath);
    } catch (error) {
      if (allowMissing && getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    assertReadableFile(before, maxBytes);
    // Nonblocking prevents a raced FIFO replacement from hanging before fstat.
    const file = await fs.open(
      filePath,
      constants.O_RDONLY +
        (constants.O_NOFOLLOW ?? 0) +
        (constants.O_NONBLOCK ?? 0)
    );
    try {
      const opened = await file.stat();
      await assertConfigDirectory(path.dirname(filePath));
      assertStableFile(before, opened);
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          length,
          buffer.length - length,
          length
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const after = await file.stat();
      const current = await fs.lstat(filePath);
      await assertConfigDirectory(path.dirname(filePath));
      assertStableFile(before, after);
      assertStableFile(before, current);
      return capturedFile(buffer, length, before);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error;
    // OS errors contain paths; parser errors can contain local file contents.
    throw new ConfigSyncError(
      'Configuration sync could not safely read a local file',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

/** Only missing files initialize storage; every parse or schema error preserves bytes. */
export function parseConfigDocument<TSchema extends z.ZodTypeAny>(
  bytes: Buffer,
  schema: TSchema
): z.output<TSchema> {
  try {
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) {
      throw new ConfigSyncError(
        'Configuration sync document is unreadable: expected UTF-8',
        ConfigSyncFailureReason.InvalidRecord
      );
    }
    const result = schema.safeParse(JSON.parse(text));
    if (!result.success) {
      throw new ConfigSyncError(
        'Configuration sync document is unreadable: unsupported format',
        ConfigSyncFailureReason.InvalidRecord
      );
    }
    return result.data;
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration sync document is unreadable',
      ConfigSyncFailureReason.InvalidRecord
    );
  }
}

/** Use the existing lock owner while stripping path-bearing infrastructure failures. */
export async function withConfigFileLock<T>(
  filePath: string,
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  try {
    const directory = assertConfigDirectory(path.dirname(filePath));
    await (signal ? waitForCloudOperation(directory, signal) : directory);
    return await withFileLock(`${filePath}.lock`, operation, { signal });
  } catch (error) {
    if (signal?.aborted)
      throw new ConfigSyncError(
        'Configuration operation deadline expired',
        ConfigSyncFailureReason.Expired
      );
    if (error instanceof MetaError && !(error instanceof FileLockTimeoutError))
      throw error;
    throw new ConfigSyncError(
      'Configuration sync could not lock local storage',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

/** Commit through the existing atomic settings writer, not an independent write lifecycle. */
export async function writeConfigFile(
  filePath: string,
  content: string,
  assertCanCommit?: () => void,
  signal?: AbortSignal
): Promise<void> {
  const directory = assertConfigDirectory(path.dirname(filePath));
  await (signal ? waitForCloudOperation(directory, signal) : directory);
  try {
    assertCanCommit?.();
    await writeSettingsFile(filePath, content);
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration sync could not commit local storage',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}
