import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  acquireFileLock,
  FileLockTimeoutError,
  releaseFileLock,
} from '@factory/runtime/auth';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import type { BinaryContent, SpaceSyncApi } from '@/services/space-sync/types';

import type { ContextFileMetadata } from '@factory/droid-sdk-core/protocol/context';
import type { z } from 'zod';

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Decodes strictly so invalid bytes fail instead of being replaced with
 * U+FFFD and published. `ignoreBOM` keeps an intentional BOM in the text.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes
    );
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new MetaError('Input is not valid UTF-8 text', {
      reason: 'invalid_utf8',
      cause: error,
    });
  }
}

/** The permission bits (e.g. 0o644) of an `fs.Stats` mode. */
export function permissionBits(mode: number): number {
  return mode % 0o1000;
}

/**
 * Creates `directory` owner-only, or restricts an existing one. A space's
 * copy holds documents and transcripts that only its members may read, so
 * other local users must not reach them even when the factory directory is
 * traversable. Windows directories inherit their parent's ACL instead.
 */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  const mode = permissionBits((await fs.promises.stat(directory)).mode);
  const groupAndOther = mode % 0o100;
  if (groupAndOther !== 0) {
    await fs.promises.chmod(directory, mode - groupAndOther);
  }
}

/** Removes files and directory trees; ones already gone are fine. */
export async function removeAll(targets: readonly string[]): Promise<void> {
  await Promise.all(
    targets.map((target) =>
      fs.promises.rm(target, { recursive: true, force: true })
    )
  );
}

/** Unlinks directory symlinks without touching their targets. Parents must already be checked. */
export async function ensureDirectory(directory: string): Promise<void> {
  try {
    const stats = await fs.promises.lstat(directory);
    if (stats.isDirectory()) return;
    if (stats.isSymbolicLink()) await fs.promises.unlink(directory);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
  }
  await fs.promises.mkdir(directory);
}

const WRITABLE_MODE = 0o644;

/** Undoes a read-only mode so the file can be replaced or removed. */
export async function makeWritable(filePath: string): Promise<void> {
  try {
    await fs.promises.chmod(filePath, WRITABLE_MODE);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
  }
}

/**
 * Writes via a temp file in the same directory and renames it into place so
 * readers never observe a partially written file. The existing file is made
 * writable first: on Windows a read-only file cannot be renamed over.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  mode = WRITABLE_MODE
): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.promises.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.space-sync-${randomUUID()}`);
  try {
    await fs.promises.writeFile(tempPath, data, { mode, flag: 'wx' });
    await makeWritable(filePath);
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    await fs.promises.rm(tempPath, { force: true });
    throw error;
  }
}

/**
 * Reads a sync-owned JSON file. A missing file is `undefined`; an unreadable
 * or invalid one is also `undefined` (with a warning) so a corrupted state
 * file degrades to a fresh sync instead of wedging the space.
 */
export async function readJsonFile<T>(
  filePath: string,
  schema: z.ZodType<T>
): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, 'utf-8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  logWarn('[SpaceSync] Ignoring invalid sync state file', { path: filePath });
  return undefined;
}

export async function writeJsonFile(
  filePath: string,
  value: unknown
): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Cross-process mutual exclusion for one sync directory. A lock whose owner
 * process on this host has exited is taken over. Returns `undefined` when the
 * lock stays held by another live process for `waitMs`.
 */
export async function withFileLock<T>(
  lockPath: string,
  waitMs: number,
  run: () => Promise<T>
): Promise<{ value: T } | undefined> {
  let token: string;
  try {
    token = await acquireFileLock(lockPath, { waitMs, pollMs: 50 });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return undefined;
    throw error;
  }
  try {
    return { value: await run() };
  } finally {
    await releaseFileLock(lockPath, token);
  }
}

const TEMP_FILE_NAME =
  /^\.space-sync-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface LocalFileEntry {
  /** Forward-slash path relative to the scanned root. */
  relativePath: string;
  size: number;
  mtimeMs: number;
}

interface LocalScan {
  files: LocalFileEntry[];
  /** Relative paths of symlinks, which are never followed or synced. */
  symlinks: string[];
}

export async function scanFiles(root: string): Promise<LocalScan> {
  const scan: LocalScan = { files: [], symlinks: [] };
  const visit = async (directory: string, prefix: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      // Only in-flight atomic writes are skipped: any other name may be a
      // document, and must be seen to be removed once it is deleted remotely.
      if (TEMP_FILE_NAME.test(entry.name)) continue;
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        scan.symlinks.push(relativePath);
      } else if (entry.isDirectory()) {
        await visit(absolutePath, relativePath);
      } else if (entry.isFile()) {
        const stats = await fs.promises.stat(absolutePath);
        scan.files.push({
          relativePath,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
        });
      }
    }
  };
  await visit(root, '');
  return scan;
}

/**
 * Resolves a forward-slash relative path inside `root`, refusing anything that
 * would escape it.
 */
export function resolveInside(root: string, relativePath: string): string {
  const resolved = path.resolve(root, ...relativePath.split('/'));
  if (!resolved.startsWith(`${path.resolve(root)}${path.sep}`)) {
    throw new MetaError('Path escapes the sync directory');
  }
  return resolved;
}

/**
 * Cancels a pending upload so it stops counting against the space's quota.
 * One that cannot be cancelled expires on its own.
 */
export async function discardFile(
  api: SpaceSyncApi,
  fileId: string
): Promise<void> {
  try {
    await api.deleteFile(fileId);
  } catch (error) {
    logWarn('[SpaceSync] Failed to cancel a pending file', {
      externalId: fileId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Uploads an image or PDF as a pending file and returns its ID. Nothing is
 * published until a document write commits the file.
 */
export async function uploadFile(
  api: SpaceSyncApi,
  content: BinaryContent & { sha256: string }
): Promise<string> {
  const upload = await api.createFile({
    contentType: content.contentType,
    sizeBytes: content.bytes.byteLength,
    sha256: content.sha256,
  });
  try {
    for (let index = 0; index < upload.partCount; index++) {
      const start = index * upload.partSizeBytes;
      await api.uploadFilePart(
        upload.fileId,
        index,
        content.bytes.subarray(start, start + upload.partSizeBytes)
      );
    }
  } catch (error) {
    await discardFile(api, upload.fileId);
    throw error;
  }
  return upload.fileId;
}

/** Downloads a committed file and checks it against its recorded size and hash. */
export async function downloadFile(
  api: SpaceSyncApi,
  file: ContextFileMetadata
): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for (let index = 0; index < file.partCount; index++) {
    parts.push(await api.readFilePart(file.fileId, index));
  }
  const bytes = Buffer.concat(parts);
  if (bytes.byteLength !== file.sizeBytes || sha256(bytes) !== file.sha256) {
    throw new MetaError(
      'The downloaded file does not match its recorded size and SHA-256',
      { reason: 'file_mismatch', externalId: file.fileId }
    );
  }
  return bytes;
}

/** Whether `downloadFile` failed because the bytes did not match, which a retry of the same file cannot fix. */
export function isFileMismatch(error: unknown): boolean {
  return (
    error instanceof MetaError && error.metadata?.reason === 'file_mismatch'
  );
}
