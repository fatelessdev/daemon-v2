import fs from 'node:fs';
import path from 'node:path';

import {
  DOC_COMMENTS_PREFIX,
  DocCommentsFolderEventRefusal,
  isDocCommentPath,
  parseDocCommentsFolderEvent,
} from '@factory/droid-sdk-core/protocol/context';
import {
  DAEMON_WORKSPACE_FILE_READ_MAX_BYTES,
  DaemonSharedFolderRefusalReason,
} from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import { isErrnoException } from '@factory/utils/errors';

import {
  FILES_TAB_LIST_MAX_BYTES,
  FILES_TAB_LIST_MAX_ENTRIES,
} from '../constants/constants';
import {
  fingerprintFileBytes,
  getOpenNoFollowFlag,
  isPathOutsideCwd,
  safeErrorCause,
  writeFully,
} from './canonical-path-safety';
import { SharedFolderRefusalError } from './errors';

import type {
  DaemonListSharedFolderResult,
  DaemonWriteSharedFolderFileRequestParams,
  DaemonWriteSharedFolderFileResult,
} from '@factory/droid-sdk-core/protocol/daemon';

const REFUSAL_CODES: Record<DaemonSharedFolderRefusalReason, JsonRpcErrorCode> =
  {
    [DaemonSharedFolderRefusalReason.NoLocalFolder]:
      JsonRpcErrorCode.INVALID_REQUEST,
    [DaemonSharedFolderRefusalReason.NotOwner]:
      JsonRpcErrorCode.INVALID_REQUEST,
    [DaemonSharedFolderRefusalReason.InvalidPath]:
      JsonRpcErrorCode.INVALID_PARAMS,
    [DaemonSharedFolderRefusalReason.InvalidContent]:
      JsonRpcErrorCode.INVALID_PARAMS,
    [DaemonSharedFolderRefusalReason.OutsideFolder]:
      JsonRpcErrorCode.INVALID_PARAMS,
    [DaemonSharedFolderRefusalReason.NotRegularFile]:
      JsonRpcErrorCode.INVALID_PARAMS,
    [DaemonSharedFolderRefusalReason.NotFound]:
      JsonRpcErrorCode.ENTITY_NOT_FOUND,
    [DaemonSharedFolderRefusalReason.Exists]: JsonRpcErrorCode.CONFLICT,
    [DaemonSharedFolderRefusalReason.Changed]: JsonRpcErrorCode.CONFLICT,
    [DaemonSharedFolderRefusalReason.NotEmpty]: JsonRpcErrorCode.CONFLICT,
    [DaemonSharedFolderRefusalReason.TooLarge]: JsonRpcErrorCode.INVALID_PARAMS,
    [DaemonSharedFolderRefusalReason.CommentEvent]:
      JsonRpcErrorCode.INVALID_PARAMS,
  };

/**
 * A refusal the client acts on: `code` is the JSON-RPC error code and
 * `reason` reaches the client as `data.reason`. Messages never carry the
 * path, which is user content.
 */
export function refuseSharedFolderRequest(
  message: string,
  reason: DaemonSharedFolderRefusalReason,
  sessionId: string
): SharedFolderRefusalError {
  return new SharedFolderRefusalError(message, {
    code: REFUSAL_CODES[reason],
    reason,
    sessionId,
  });
}

/** Whether `get_workspace_file_content`, which trims its path, reads this one. */
function isReadableSharedFolderPath(relativePath: string): boolean {
  return relativePath === relativePath.trim();
}

/**
 * A path inside the shared folder as the folders leading to its entry and
 * the entry's name, split the way this machine splits paths, so a listed
 * POSIX name holding a backslash addresses that same entry. `.` and empty
 * segments count for nothing. Refuses empty and absolute paths, NULs, and
 * any segment of only dots and spaces, which covers `..` and the forms
 * Windows trims to it. Also refuses a path that starts or ends with
 * whitespace: `get_workspace_file_content` trims the path it reads, so such
 * a file could not be read back.
 */
export function parseSharedFolderPath(
  relativePath: string,
  sessionId: string
): { folderSegments: string[]; name: string } {
  const invalid = (message: string) =>
    refuseSharedFolderRequest(
      message,
      DaemonSharedFolderRefusalReason.InvalidPath,
      sessionId
    );
  if (relativePath.includes('\0')) throw invalid('The path contains a NUL');
  if (
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw invalid('The path must be relative to the shared folder');
  }
  const segments = relativePath
    .split(path.sep === '\\' ? /[/\\]/ : '/')
    .filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => /^[. ]+$/.test(segment))) {
    throw invalid('The path must stay inside the shared folder');
  }
  if (!isReadableSharedFolderPath(segments.join('/'))) {
    throw invalid('The path must not start or end with whitespace');
  }
  const name = segments.pop();
  if (name === undefined) {
    throw invalid('The path must name an entry inside the shared folder');
  }
  return { folderSegments: segments, name };
}

async function lstatIfExists(target: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(target);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The shared folder's real path; refused when the folder is gone. */
async function resolveSharedFolderRoot(
  root: string,
  sessionId: string
): Promise<string> {
  const failed = (error: unknown) =>
    new MetaError('Failed to resolve the shared folder', {
      sessionId,
      cause: safeErrorCause(error),
    });
  const realRoot = await fs.promises.realpath(root).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw failed(error);
  });
  const stat =
    realRoot &&
    (await fs.promises.stat(realRoot).catch((error: unknown) => {
      throw failed(error);
    }));
  if (realRoot && stat && stat.isDirectory()) return realRoot;
  throw refuseSharedFolderRequest(
    'This workstream has no local shared folder',
    DaemonSharedFolderRefusalReason.NoLocalFolder,
    sessionId
  );
}

/**
 * The real path of the folder `folderSegments` names under `realRoot`,
 * walking one segment at a time so a symlink is followed only once its real
 * path is known to be inside the root. With `create`, missing folders are
 * made, each inside a folder already checked; without it they are refused.
 */
async function resolveFolderInsideRoot({
  realRoot,
  folderSegments,
  create,
  sessionId,
}: {
  realRoot: string;
  folderSegments: readonly string[];
  create: boolean;
  sessionId: string;
}): Promise<string> {
  let current = realRoot;
  for (const segment of folderSegments) {
    const next = path.join(current, segment);
    let stat = await lstatIfExists(next);
    if (!stat) {
      if (!create) {
        throw refuseSharedFolderRequest(
          'No such entry in the shared folder',
          DaemonSharedFolderRefusalReason.NotFound,
          sessionId
        );
      }
      await fs.promises.mkdir(next).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'EEXIST') return;
        throw error;
      });
      stat = await fs.promises.lstat(next);
    }
    if (stat.isSymbolicLink()) {
      const realNext = await fs.promises
        .realpath(next)
        .catch((error: unknown) => {
          if (
            isErrnoException(error) &&
            (error.code === 'ENOENT' || error.code === 'ELOOP')
          ) {
            throw refuseSharedFolderRequest(
              'A folder in the path is a broken link',
              DaemonSharedFolderRefusalReason.OutsideFolder,
              sessionId
            );
          }
          throw error;
        });
      if (isPathOutsideCwd(realRoot, realNext)) {
        throw refuseSharedFolderRequest(
          'The path leads outside the shared folder',
          DaemonSharedFolderRefusalReason.OutsideFolder,
          sessionId
        );
      }
      if (!(await fs.promises.stat(realNext)).isDirectory()) {
        throw refuseSharedFolderRequest(
          'A folder in the path is not a folder',
          DaemonSharedFolderRefusalReason.InvalidPath,
          sessionId
        );
      }
      current = realNext;
    } else if (stat.isDirectory()) {
      current = next;
    } else {
      throw refuseSharedFolderRequest(
        'A folder in the path is not a folder',
        DaemonSharedFolderRefusalReason.InvalidPath,
        sessionId
      );
    }
  }
  // Each step is checked as it is taken; this guards the result itself.
  const realFolder = await fs.promises.realpath(current);
  if (isPathOutsideCwd(realRoot, realFolder)) {
    throw refuseSharedFolderRequest(
      'The path leads outside the shared folder',
      DaemonSharedFolderRefusalReason.OutsideFolder,
      sessionId
    );
  }
  return realFolder;
}

/** A file's version as clients see it: its modification time in whole ms. */
export function getModifiedAtMs(stat: fs.Stats): number {
  return Math.floor(stat.mtimeMs);
}

const changesInFlight = new Map<string, Promise<void>>();

/**
 * Runs `change` once every earlier change to the same shared folder has
 * settled, so one change's check and write never interleave with another's.
 */
async function serializeFolderChange<T>(
  realRoot: string,
  change: () => Promise<T>
): Promise<T> {
  const previous = changesInFlight.get(realRoot) ?? Promise.resolve();
  const result = previous.then(change);
  const settled = result.then(
    () => undefined,
    () => undefined
  );
  changesInFlight.set(realRoot, settled);
  try {
    return await result;
  } finally {
    if (changesInFlight.get(realRoot) === settled) {
      changesInFlight.delete(realRoot);
    }
  }
}

/** Writes are capped at the read limit so a written file can be read back. */
function assertWithinFileCap(byteLength: number, sessionId: string): void {
  if (byteLength > DAEMON_WORKSPACE_FILE_READ_MAX_BYTES) {
    throw refuseSharedFolderRequest(
      'The file is larger than 15 MB',
      DaemonSharedFolderRefusalReason.TooLarge,
      sessionId
    );
  }
}

function decodeContent(
  content: string,
  encoding: DaemonWriteSharedFolderFileRequestParams['encoding'],
  sessionId: string
): Buffer {
  if (encoding !== 'base64') {
    const bytes = Buffer.from(content, 'utf-8');
    assertWithinFileCap(bytes.byteLength, sessionId);
    return bytes;
  }
  // Checked before decoding so an oversized upload is not decoded at all.
  assertWithinFileCap(Math.floor((content.length * 3) / 4) - 2, sessionId);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content) || content.length % 4 !== 0) {
    throw refuseSharedFolderRequest(
      'The content is not valid base64',
      DaemonSharedFolderRefusalReason.InvalidContent,
      sessionId
    );
  }
  const bytes = Buffer.from(content, 'base64');
  assertWithinFileCap(bytes.byteLength, sessionId);
  return bytes;
}

/**
 * Writes `bytes` to a new file and returns its stats; undefined when one
 * appeared meanwhile.
 */
async function createFile(
  target: string,
  bytes: Buffer
): Promise<fs.Stats | undefined> {
  let fileHandle: fs.promises.FileHandle;
  try {
    fileHandle = await fs.promises.open(
      target,
      fs.constants.O_WRONLY +
        fs.constants.O_CREAT +
        fs.constants.O_EXCL +
        getOpenNoFollowFlag()
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') return undefined;
    throw error;
  }
  try {
    await writeFully(fileHandle, bytes);
    return await fileHandle.stat();
  } finally {
    await fileHandle.close().catch(() => undefined);
  }
}

/** Another name for the file may sit outside the folder, so it is refused. */
function assertSingleLink(stat: fs.Stats, sessionId: string): void {
  if (stat.nlink > 1) {
    throw refuseSharedFolderRequest(
      'The file has other links',
      DaemonSharedFolderRefusalReason.NotRegularFile,
      sessionId
    );
  }
}

const COMMENTS_FOLDER = DOC_COMMENTS_PREFIX.slice(0, -1);

/**
 * Whether a path inside the shared folder, as its `/`-separated folders,
 * lies in the comment events folder. The name is compared without case: on
 * a case-insensitive disk `.Comments` is that same folder.
 */
function isInCommentsFolder(folders: readonly string[]): boolean {
  return folders[0]?.toLowerCase() === COMMENTS_FOLDER;
}

/** The `/`-separated folders from `realRoot` to `realFolder`. */
function foldersFromRoot(realRoot: string, realFolder: string): string[] {
  const relative = path.relative(realRoot, realFolder);
  return relative ? relative.split(path.sep) : [];
}

function refuseCommentEvent(message: string, sessionId: string) {
  return refuseSharedFolderRequest(
    message,
    DaemonSharedFolderRefusalReason.CommentEvent,
    sessionId
  );
}

const REFUSALS: Record<DocCommentsFolderEventRefusal, string> = {
  [DocCommentsFolderEventRefusal.NotEventPath]:
    'The path is not a comment or review event path',
  [DocCommentsFolderEventRefusal.InvalidEvent]: 'The event is not valid',
  [DocCommentsFolderEventRefusal.IdsMismatch]:
    'The event ids do not match its path',
};

/**
 * Holds a write under `.comments/` to the rules Prem keeps for comment and
 * review events: a new file only, at an event path, holding a valid event
 * whose ids match that path. A local folder records no writer, so Prem's
 * writer checks have nothing to check here. Agents write the folder
 * directly, so this binds clients only.
 */
function assertCommentEventWrite({
  relativePath,
  bytes,
  createOnly,
  sessionId,
}: {
  relativePath: string;
  bytes: Buffer;
  createOnly: boolean | undefined;
  sessionId: string;
}): void {
  if (!createOnly) {
    throw refuseCommentEvent('Comment events are only created', sessionId);
  }

  const parsed = parseDocCommentsFolderEvent(relativePath, () => {
    try {
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      );
    } catch (error) {
      // The parse error can quote the content, so only its kind is kept.
      throw refuseCommentEvent(
        error instanceof SyntaxError
          ? 'The event is not JSON'
          : 'The event is not UTF-8',
        sessionId
      );
    }
  });

  if (parsed.kind === 'refused') {
    throw refuseCommentEvent(REFUSALS[parsed.reason], sessionId);
  }
}

/**
 * Replaces the file `expected` describes and returns its new stats. The new
 * version is always later than the old one, even when the clock has not
 * moved on, so a client holding the old version cannot overwrite the new.
 */
async function replaceFile({
  target,
  expected,
  bytes,
  baseFingerprint,
  baseModifiedAtMs,
  sessionId,
}: {
  target: string;
  expected: fs.Stats;
  bytes: Buffer;
  baseFingerprint: string | undefined;
  baseModifiedAtMs: number | undefined;
  sessionId: string;
}): Promise<fs.Stats> {
  const fileHandle = await fs.promises.open(
    target,
    fs.constants.O_RDWR + getOpenNoFollowFlag()
  );
  try {
    const opened = await fileHandle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino
    ) {
      throw refuseSharedFolderRequest(
        'The file changed before it could be written',
        DaemonSharedFolderRefusalReason.Changed,
        sessionId
      );
    }
    assertSingleLink(opened, sessionId);
    const changed =
      (baseModifiedAtMs !== undefined &&
        getModifiedAtMs(opened) !== baseModifiedAtMs) ||
      (baseFingerprint !== undefined &&
        // No read returns more than the cap, so a larger file cannot be the
        // one the change started from.
        (opened.size > DAEMON_WORKSPACE_FILE_READ_MAX_BYTES ||
          fingerprintFileBytes(await fileHandle.readFile()) !==
            baseFingerprint));
    if (changed) {
      throw refuseSharedFolderRequest(
        'The file changed since the edit started',
        DaemonSharedFolderRefusalReason.Changed,
        sessionId
      );
    }
    await writeFully(fileHandle, bytes);
    await fileHandle.truncate(bytes.byteLength);
    const written = await fileHandle.stat();
    if (getModifiedAtMs(written) > getModifiedAtMs(opened)) return written;
    // Half a millisecond past keeps the version at the next millisecond
    // through the conversion to seconds, which can round down.
    await fileHandle.utimes(
      written.atime,
      (getModifiedAtMs(opened) + 1.5) / 1000
    );
    return await fileHandle.stat();
  } finally {
    await fileHandle.close().catch(() => undefined);
  }
}

/**
 * Creates or replaces one file inside the shared folder at `root`, creating
 * missing folders on the way. An existing target must be a regular file
 * with no other links; `createOnly` refuses one, and `baseFingerprint` or
 * `baseModifiedAtMs` refuse a write when the file is no longer the one the
 * change started from. `baseModifiedAtMs` is the weaker check: a write from
 * outside the daemon in the same millisecond as the version was read keeps
 * it. Under `.comments/` only a new, valid comment event is written.
 */
export async function writeSharedFolderFile({
  root,
  params,
}: {
  root: string;
  params: DaemonWriteSharedFolderFileRequestParams;
}): Promise<DaemonWriteSharedFolderFileResult> {
  const { sessionId, baseFingerprint, baseModifiedAtMs, createOnly } = params;
  const { folderSegments, name } = parseSharedFolderPath(
    params.path,
    sessionId
  );
  const bytes = decodeContent(params.content, params.encoding, sessionId);
  if (isInCommentsFolder(folderSegments)) {
    assertCommentEventWrite({
      relativePath: [...folderSegments, name].join('/'),
      bytes,
      createOnly,
      sessionId,
    });
  }
  const realRoot = await resolveSharedFolderRoot(root, sessionId);
  try {
    return await serializeFolderChange(realRoot, async () => {
      const folder = await resolveFolderInsideRoot({
        realRoot,
        folderSegments,
        create: true,
        sessionId,
      });
      // A symlinked folder that leads into `.comments/` reaches its events
      // by another path, which is never an event path.
      if (
        !isInCommentsFolder(folderSegments) &&
        isInCommentsFolder(foldersFromRoot(realRoot, folder))
      ) {
        throw refuseCommentEvent(
          REFUSALS[DocCommentsFolderEventRefusal.NotEventPath],
          sessionId
        );
      }
      const target = path.join(folder, name);
      // A file created between the check and the open is replaced on the
      // second pass, unless the caller asked for a new file only.
      for (let attempt = 0; attempt < 2; attempt++) {
        const existing = await lstatIfExists(target);
        if (existing && !existing.isFile()) {
          throw refuseSharedFolderRequest(
            'The path names something other than a file',
            DaemonSharedFolderRefusalReason.NotRegularFile,
            sessionId
          );
        }
        if (existing && createOnly) {
          throw refuseSharedFolderRequest(
            'The file already exists',
            DaemonSharedFolderRefusalReason.Exists,
            sessionId
          );
        }
        if (existing) assertSingleLink(existing, sessionId);
        if (
          !existing &&
          (baseFingerprint !== undefined || baseModifiedAtMs !== undefined)
        ) {
          throw refuseSharedFolderRequest(
            'The file no longer exists',
            DaemonSharedFolderRefusalReason.Changed,
            sessionId
          );
        }
        const written = existing
          ? await replaceFile({
              target,
              expected: existing,
              bytes,
              baseFingerprint,
              baseModifiedAtMs,
              sessionId,
            })
          : await createFile(target, bytes);
        if (written) {
          return {
            byteLength: bytes.byteLength,
            fingerprint: fingerprintFileBytes(bytes),
            modifiedAtMs: getModifiedAtMs(written),
          };
        }
      }
      throw refuseSharedFolderRequest(
        'The file changed before it could be written',
        DaemonSharedFolderRefusalReason.Changed,
        sessionId
      );
    });
  } catch (error) {
    if (error instanceof MetaError) throw error;
    throw new MetaError('Failed to write the shared folder file', {
      sessionId,
      cause: safeErrorCause(error),
    });
  }
}

/**
 * Deletes one regular file or one empty folder inside the shared folder at
 * `root`. Symlinks, special files and folders with anything in them are
 * refused, and so are the folder itself and anything under `.comments/`,
 * whose events never change.
 */
export async function deleteSharedFolderEntry({
  root,
  sessionId,
  relativePath,
}: {
  root: string;
  sessionId: string;
  relativePath: string;
}): Promise<void> {
  const { folderSegments, name } = parseSharedFolderPath(
    relativePath,
    sessionId
  );
  if (isInCommentsFolder(folderSegments)) {
    throw refuseCommentEvent('Comment events cannot be deleted', sessionId);
  }
  const realRoot = await resolveSharedFolderRoot(root, sessionId);
  try {
    await serializeFolderChange(realRoot, async () => {
      const folder = await resolveFolderInsideRoot({
        realRoot,
        folderSegments,
        create: false,
        sessionId,
      });
      if (isInCommentsFolder(foldersFromRoot(realRoot, folder))) {
        throw refuseCommentEvent('Comment events cannot be deleted', sessionId);
      }
      const target = path.join(folder, name);
      const existing = await lstatIfExists(target);
      if (!existing) {
        throw refuseSharedFolderRequest(
          'No such entry in the shared folder',
          DaemonSharedFolderRefusalReason.NotFound,
          sessionId
        );
      }
      if (existing.isFile()) {
        await fs.promises.unlink(target);
        return;
      }
      if (!existing.isDirectory()) {
        throw refuseSharedFolderRequest(
          'Only files and empty folders can be deleted',
          DaemonSharedFolderRefusalReason.NotRegularFile,
          sessionId
        );
      }
      await fs.promises.rmdir(target).catch((error: unknown) => {
        if (
          isErrnoException(error) &&
          (error.code === 'ENOTEMPTY' || error.code === 'EEXIST')
        ) {
          throw refuseSharedFolderRequest(
            'The folder is not empty',
            DaemonSharedFolderRefusalReason.NotEmpty,
            sessionId
          );
        }
        throw error;
      });
    });
  } catch (error) {
    if (error instanceof MetaError) throw error;
    throw new MetaError('Failed to delete the shared folder entry', {
      sessionId,
      cause: safeErrorCause(error),
    });
  }
}

/** Files stat'ed at once while listing; their results are taken in walk order. */
const LIST_STAT_CONCURRENCY = 32;

interface SharedFolderWalkEntry {
  /** `/`-separated path inside the shared folder. */
  relativePath: string;
  absolutePath: string;
}

/**
 * Every regular file under `folder`, whose path inside the shared folder is
 * `label`, in name order, and the comment events under `.comments/` only
 * with `includeComments`. Symlinks are left out: one may point anywhere on
 * the machine, and only what is in the folder is listed.
 */
async function* walkSharedFolder(
  folder: string,
  label: string,
  includeComments: boolean
): AsyncGenerator<SharedFolderWalkEntry> {
  const entries = await fs.promises.readdir(folder, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const relativePath = label ? `${label}/${entry.name}` : entry.name;
    const absolutePath = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      if (!includeComments && isDocCommentPath(`${relativePath}/`)) continue;
      yield* walkSharedFolder(absolutePath, relativePath, includeComments);
    } else if (entry.isFile()) {
      yield { relativePath, absolutePath };
    }
  }
}

/**
 * The files of the shared folder at `root`, hidden ones included, each with
 * its size and version, up to `limit` and never past the daemon's caps on
 * entries and serialized size. With `pathPrefix`, only the files under that
 * folder, which lists as empty while it does not exist. Comment events under
 * `.comments/` are listed only for a `pathPrefix` there, as Prem lists them,
 * so one doc's comments are fetched without every other doc's. A file whose
 * path starts or ends with whitespace is left out, since it could not be read
 * back by that path.
 */
export async function listSharedFolder({
  root,
  sessionId,
  limit,
  pathPrefix,
}: {
  root: string;
  sessionId: string;
  limit: number | undefined;
  pathPrefix?: string | undefined;
}): Promise<DaemonListSharedFolderResult> {
  const prefixSegments: string[] = [];
  if (pathPrefix !== undefined) {
    const { folderSegments, name } = parseSharedFolderPath(
      pathPrefix,
      sessionId
    );
    prefixSegments.push(...folderSegments, name);
  }
  const realRoot = await resolveSharedFolderRoot(root, sessionId);
  const maxEntries = Math.min(
    limit ?? FILES_TAB_LIST_MAX_ENTRIES,
    FILES_TAB_LIST_MAX_ENTRIES
  );
  const entries: DaemonListSharedFolderResult['entries'] = [];
  let serializedBytes = 2;
  const pending: {
    relativePath: string;
    stat: Promise<{ stat: fs.Stats | undefined } | { error: unknown }>;
  }[] = [];
  /** Lists the oldest pending file; true once the listing is full. */
  const listOldest = async (): Promise<boolean> => {
    const next = pending.shift();
    if (!next) return false;
    if (entries.length >= maxEntries) return true;
    const result = await next.stat;
    if ('error' in result) throw result.error;
    // Gone or replaced since the folder was read.
    if (!result.stat?.isFile()) return false;
    const listed = {
      path: next.relativePath,
      sizeBytes: result.stat.size,
      modifiedAtMs: getModifiedAtMs(result.stat),
    };
    serializedBytes += Buffer.byteLength(JSON.stringify(listed), 'utf8') + 1;
    if (serializedBytes > FILES_TAB_LIST_MAX_BYTES) return true;
    entries.push(listed);
    return false;
  };
  try {
    let folder = realRoot;
    if (prefixSegments.length > 0) {
      try {
        folder = await resolveFolderInsideRoot({
          realRoot,
          folderSegments: prefixSegments,
          create: false,
          sessionId,
        });
      } catch (error) {
        // Such as the comments of a doc nobody has commented on yet.
        if (
          error instanceof SharedFolderRefusalError &&
          error.reason === DaemonSharedFolderRefusalReason.NotFound
        ) {
          return { entries, truncated: false };
        }
        throw error;
      }
    }
    const label = prefixSegments.join('/');
    for await (const { relativePath, absolutePath } of walkSharedFolder(
      folder,
      label,
      isDocCommentPath(`${label}/`)
    )) {
      if (!isReadableSharedFolderPath(relativePath)) continue;
      // Settled into values so a stat left behind by an early return never
      // rejects unhandled.
      pending.push({
        relativePath,
        stat: lstatIfExists(absolutePath).then(
          (stat) => ({ stat }),
          (error: unknown) => ({ error })
        ),
      });
      if (pending.length >= LIST_STAT_CONCURRENCY && (await listOldest())) {
        return { entries, truncated: true };
      }
    }
    while (pending.length > 0) {
      if (await listOldest()) return { entries, truncated: true };
    }
  } catch (error) {
    if (error instanceof MetaError) throw error;
    throw new MetaError('Failed to list the shared folder', {
      sessionId,
      cause: safeErrorCause(error),
    });
  }
  return { entries, truncated: false };
}
