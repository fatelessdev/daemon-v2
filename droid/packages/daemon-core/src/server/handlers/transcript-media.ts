import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { detectContextFileContentType } from '@factory/droid-sdk-core/protocol/context';
import {
  DAEMON_WORKSPACE_FILE_READ_MAX_BYTES,
  DaemonTranscriptMediaRefusalReason,
} from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import {
  getFactoryEvidenceDir,
  getFactoryHome,
} from '@factory/runtime/cli/home';
import {
  arePathsEqual,
  isPathEqualOrDescendant,
} from '@factory/runtime/shell/path-comparison';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors';

import { getOpenNoFollowFlag, safeErrorCause } from './canonical-path-safety';
import { PREVIEW_MIME_BY_EXTENSION } from './constants';
import { TranscriptMediaRefusalError } from './errors';

import type { DaemonGetTranscriptMediaResult } from '@factory/droid-sdk-core/protocol/daemon';

const REFUSAL_CODES: Record<
  DaemonTranscriptMediaRefusalReason,
  JsonRpcErrorCode
> = {
  [DaemonTranscriptMediaRefusalReason.NotFound]:
    JsonRpcErrorCode.ENTITY_NOT_FOUND,
  [DaemonTranscriptMediaRefusalReason.NotAllowed]:
    JsonRpcErrorCode.INVALID_REQUEST,
  [DaemonTranscriptMediaRefusalReason.TooLarge]:
    JsonRpcErrorCode.INVALID_PARAMS,
};

function refuse(
  message: string,
  reason: DaemonTranscriptMediaRefusalReason,
  sessionId: string
): TranscriptMediaRefusalError {
  return new TranscriptMediaRefusalError(message, {
    code: REFUSAL_CODES[reason],
    reason,
    sessionId,
  });
}

const notAllowed = (message: string, sessionId: string) =>
  refuse(message, DaemonTranscriptMediaRefusalReason.NotAllowed, sessionId);
const notFound = (sessionId: string) =>
  refuse(
    'No such file',
    DaemonTranscriptMediaRefusalReason.NotFound,
    sessionId
  );

interface MediaType {
  mimeType: string;
  /** Whether the file's first bytes are of this type. */
  matches: (head: Uint8Array) => boolean;
}

/** Whether a file's first bytes are of `mimeType`. */
type MediaSignature = (head: Uint8Array, mimeType: string) => boolean;

const startsWith = (bytes: Uint8Array, signature: string, offset = 0) =>
  [...signature].every(
    (char, index) => bytes[offset + index] === char.charCodeAt(0)
  );

const imageBytes: MediaSignature = (head, mimeType) =>
  detectContextFileContentType(head) === mimeType;
// MP4 and QuickTime files open with an `ftyp` box.
const isoMediaBytes: MediaSignature = (head) => startsWith(head, 'ftyp', 4);

/**
 * The images and videos the transcript renders, by extension. SVG is left
 * out: it is a document that can run script, not a picture.
 */
const MEDIA_SIGNATURES: Readonly<Record<string, MediaSignature>> = {
  '.png': imageBytes,
  '.jpg': imageBytes,
  '.jpeg': imageBytes,
  '.gif': imageBytes,
  '.webp': imageBytes,
  '.mp4': isoMediaBytes,
  '.m4v': isoMediaBytes,
  '.mov': isoMediaBytes,
  '.webm': (head) => startsWith(head, '\x1a\x45\xdf\xa3'),
  '.ogv': (head) => startsWith(head, 'OggS'),
};

function getMediaType(filePath: string): MediaType | undefined {
  const extension = path.extname(filePath).toLowerCase();
  const signature = MEDIA_SIGNATURES[extension];
  const mimeType = PREVIEW_MIME_BY_EXTENSION[extension];
  if (!signature || !mimeType) return undefined;
  return { mimeType, matches: (head) => signature(head, mimeType) };
}

/**
 * Whether `filePath` is absolute and local, with no `..`: a network share
 * would have Windows connect, with the user's credentials, just to resolve
 * it, and a `..` after a symlink leads somewhere its text does not say.
 */
function isPlainAbsolutePath(filePath: string): boolean {
  return (
    !filePath.includes('\0') &&
    path.isAbsolute(filePath) &&
    !/^[/\\]{2}/.test(filePath) &&
    !filePath.split(/[/\\]/).some((segment) => segment === '..')
  );
}

/** Their disks usually ignore case, so `~/.SSH` is `~/.ssh` there. */
function foldCase(value: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? value.toLowerCase()
    : value;
}

/** Credentials and keys go by these names wherever they are. */
function isPrivateFileName(filePath: string): boolean {
  const name = foldCase(path.basename(filePath));
  return (
    name.startsWith('.env') ||
    name.endsWith('.pem') ||
    name.endsWith('.key') ||
    name.startsWith('id_')
  );
}

const PRIVATE_HOME_FOLDERS = [
  '.ssh',
  '.aws',
  '.gnupg',
  path.join('.config', 'gcloud'),
  '.kube',
  '.docker',
];

async function withRealPath(folder: string): Promise<string[]> {
  const real = await fs.promises.realpath(folder).catch(() => undefined);
  return real === undefined || real === folder ? [folder] : [folder, real];
}

async function isUnderAny(
  realPath: string,
  folders: readonly string[]
): Promise<boolean> {
  const candidates = (await Promise.all(folders.map(withRealPath))).flat();
  return candidates.some((folder) =>
    isPathEqualOrDescendant(foldCase(realPath), foldCase(folder))
  );
}

/**
 * Whether a file's real path is in a folder that holds credentials, or in
 * the Factory folder outside its evidence folder. The real path of each
 * folder counts too, since the file's path is real.
 */
async function isInPrivateFolder(realPath: string): Promise<boolean> {
  const homes = [...new Set([os.homedir(), getFactoryHome()])];
  const credentialFolders = homes.flatMap((home) =>
    PRIVATE_HOME_FOLDERS.map((folder) => path.join(home, folder))
  );
  if (await isUnderAny(realPath, credentialFolders)) return true;
  const factoryFolders = homes.flatMap((home) => [
    path.join(home, '.factory'),
    path.join(home, getFactoryDirName()),
  ]);
  return (
    (await isUnderAny(realPath, factoryFolders)) &&
    !(await isUnderAny(realPath, [getFactoryEvidenceDir()]))
  );
}

async function realPathOf(filePath: string, sessionId: string) {
  try {
    return await fs.promises.realpath(filePath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') throw notFound(sessionId);
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      throw notAllowed('The file cannot be reached', sessionId);
    }
    throw new MetaError('Failed to resolve the file', {
      sessionId,
      cause: safeErrorCause(error),
    });
  }
}

/** Up to `limit` bytes from the start of the file. */
async function readUpTo(
  fileHandle: fs.promises.FileHandle,
  limit: number
): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let total = 0;
  while (total < limit) {
    const { bytesRead } = await fileHandle.read(
      buffer,
      total,
      limit - total,
      total
    );
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

/**
 * Where an open file is, read from the handle rather than from its path, so a
 * parent folder swapped to a symlink and back while it opened is seen. Only
 * Linux reports it; undefined elsewhere.
 */
async function getOpenedRealPath(
  fileHandle: fs.promises.FileHandle
): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  return await fs.promises
    .realpath(`/proc/self/fd/${fileHandle.fd}`)
    .catch(() => undefined);
}

/**
 * The bytes of the regular file at `realPath`, checked on the open handle:
 * the file opened is the one `expected` describes, has no other links (one
 * may sit in a private folder), is within the cap, and is still where
 * `filePath` leads once open. On Linux the handle's own path must be
 * `realPath`, so a swap at any point is refused. Elsewhere a parent folder
 * swapped away and back between the path checks goes unseen; that takes a
 * process already writing on the machine.
 */
async function readCheckedFile({
  filePath,
  realPath,
  sessionId,
}: {
  filePath: string;
  realPath: string;
  sessionId: string;
}): Promise<Buffer> {
  const changed = () =>
    notAllowed('The file changed before it could be read', sessionId);
  let expected: fs.Stats;
  try {
    expected = await fs.promises.lstat(realPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') throw notFound(sessionId);
    throw changed();
  }
  if (!expected.isFile()) {
    throw notAllowed('The path is not a regular file', sessionId);
  }
  let fileHandle: fs.promises.FileHandle;
  try {
    // Nonblocking, so a FIFO swapped in after the lstat cannot hold the open
    // until a writer comes; the handle's stat then refuses it.
    fileHandle = await fs.promises.open(
      realPath,
      fs.constants.O_RDONLY +
        getOpenNoFollowFlag() +
        (fs.constants.O_NONBLOCK ?? 0)
    );
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') throw notFound(sessionId);
    throw changed();
  }
  try {
    const opened = await fileHandle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino
    ) {
      throw changed();
    }
    if (opened.nlink !== 1) {
      throw notAllowed('The file has other links', sessionId);
    }
    if (opened.size > DAEMON_WORKSPACE_FILE_READ_MAX_BYTES) {
      throw refuse(
        'The file is larger than 15 MB',
        DaemonTranscriptMediaRefusalReason.TooLarge,
        sessionId
      );
    }
    if ((await realPathOf(filePath, sessionId)) !== realPath) throw changed();
    const openedRealPath = await getOpenedRealPath(fileHandle);
    if (openedRealPath !== undefined && openedRealPath !== realPath) {
      throw changed();
    }
    // One byte past the size tells a file that grew since the stat.
    const bytes = await readUpTo(fileHandle, opened.size + 1);
    if (bytes.byteLength > opened.size) throw changed();
    return bytes;
  } catch (error) {
    if (error instanceof MetaError) throw error;
    throw new MetaError('Failed to read the file', {
      sessionId,
      cause: safeErrorCause(error),
    });
  } finally {
    await fileHandle.close().catch(() => undefined);
  }
}

/**
 * Reads an image or video an agent message in the session embeds, for the
 * transcript to show, to the session's owner and members alike. Refused
 * unless `filePath` is absolute, names an image or video both as given and
 * once symlinks are followed, is one of `getEmbeddedPaths`, leads nowhere
 * private, and the file's bytes are of its type. Nothing here logs or
 * reports the path.
 */
export async function readTranscriptMedia({
  sessionId,
  filePath,
  getEmbeddedPaths,
}: {
  sessionId: string;
  filePath: string;
  getEmbeddedPaths: () => Promise<readonly string[]>;
}): Promise<DaemonGetTranscriptMediaResult> {
  if (!isPlainAbsolutePath(filePath)) {
    throw notAllowed(
      'The path must be absolute and local, without ..',
      sessionId
    );
  }
  if (!getMediaType(filePath) || isPrivateFileName(filePath)) {
    throw notAllowed('Only images and videos are read', sessionId);
  }
  // Checked before the disk is touched, so a refusal says nothing about
  // whether a file exists.
  const embeddedPaths = await getEmbeddedPaths();
  if (
    !embeddedPaths.some(
      (embedded) =>
        isPlainAbsolutePath(embedded) && arePathsEqual(embedded, filePath)
    )
  ) {
    throw notAllowed('No agent message in the session embeds it', sessionId);
  }
  const realPath = await realPathOf(filePath, sessionId);
  const mediaType = getMediaType(realPath);
  if (!mediaType || isPrivateFileName(realPath)) {
    throw notAllowed('Only images and videos are read', sessionId);
  }
  if (await isInPrivateFolder(realPath)) {
    throw notAllowed('The file is in a private folder', sessionId);
  }
  const bytes = await readCheckedFile({ filePath, realPath, sessionId });
  if (!mediaType.matches(bytes)) {
    throw notAllowed('The file is not of its type', sessionId);
  }
  return { content: bytes.toString('base64'), mimeType: mediaType.mimeType };
}
