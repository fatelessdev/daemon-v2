import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import {
  ExternalImportItemStage,
  ExternalImportReasonCode,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import {
  getErrorCode,
  isDiskFullErrno,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';

import {
  PublishingRename,
  withFileLockSyncSection,
} from '../../../file-lock/src';
import { renameStoreSync } from '../../../json-store/src';
import {
  sanitizePathToDirectoryName,
  sessionFilePathsForProjectKey,
  sessionProjectKey,
} from '../../../session-paths/src';
import { sha256Hex } from '../ids';
import { runStepsYielding } from '../normalize/steps';
import { prepareImportedPair, transcriptLines } from './build';
import {
  MAX_TRANSCRIPT_BYTES,
  SIDECAR_SUFFIX,
  TEMP_FILE_SUFFIX,
  TRANSCRIPT_SUFFIX,
} from './constants';
import { InterruptedWriteState, PairState, WriteOutcomeKind } from './enums';
import { createPairValidator } from './validate';

import type { WorkSteps } from '../normalize/types';
import type { ImporterHost } from '../types';
import type { PairProblem } from './enums';
import type {
  InterruptedWrite,
  PreparedPair,
  WriteSessionOutcome,
  WriteSessionParams,
  WrittenPair,
} from './types';
import type { FileHandle } from 'node:fs/promises';

const TEMP_FILE_MODE = 0o600;
/** A temporary file's name after `.<factory session id>`: a UUID and the file's role. */
const TEMP_NAME_TAIL = new RegExp(
  `^\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(transcript|sidecar)${TEMP_FILE_SUFFIX.replaceAll('.', '\\.')}$`
);
const TRANSCRIPT_TEMP_SUFFIX = `.transcript${TEMP_FILE_SUFFIX}`;
/** The temporary transcript is written in chunks of about this many characters. */
const WRITE_CHUNK_CHARS = 1024 * 1024;
/** The read-back hashes this many bytes between turns of the event loop. */
const HASH_SLICE_BYTES = 8 * 1024 * 1024;

function failed(
  reason: ExternalImportReasonCode,
  stage: ExternalImportItemStage
): WriteSessionOutcome {
  return { kind: WriteOutcomeKind.Failed, reason, stage };
}

function outsideSessionsFolder(): WriteSessionOutcome {
  logWarn(
    '[ExternalImport] Imported session folder leads out of the sessions folder',
    {
      reason: 'outside_sessions_folder',
    }
  );
  return failed(
    ExternalImportReasonCode.WriteFailed,
    ExternalImportItemStage.Writing
  );
}

function writeFailure(error: unknown): WriteSessionOutcome {
  return failed(
    isDiskFullErrno(error)
      ? ExternalImportReasonCode.DiskFull
      : ExternalImportReasonCode.WriteFailed,
    ExternalImportItemStage.Writing
  );
}

/**
 * Where a session filed under `cwd` is written, by the session layout's own
 * owner; undefined when the id or the folder would leave the sessions folder.
 */
export function transcriptPathFor(
  sessionsDir: string,
  cwd: string,
  factorySessionId: string
): string | undefined {
  return sessionFilePathsForProjectKey({
    sessionsDir,
    projectKey: sanitizePathToDirectoryName(cwd),
    sessionId: factorySessionId,
  })?.transcriptPath;
}

/** The Factory sessions folder of a host, the only folder the importer writes sessions in. */
export function importedSessionsDir(
  host: Pick<ImporterHost, 'factoryHome'>
): string {
  return join(host.factoryHome(), 'sessions');
}

/** The transcript a rebuild replaces, when it is the session's own file. */
function replacedTranscriptPath(
  replace: WrittenPair,
  factorySessionId: string
): string | undefined {
  return basename(replace.transcriptPath) ===
    `${factorySessionId}${TRANSCRIPT_SUFFIX}`
    ? replace.transcriptPath
    : undefined;
}

/** The `.settings.json` beside a transcript. */
export function sidecarPathFor(transcriptPath: string): string {
  const base = transcriptPath.endsWith(TRANSCRIPT_SUFFIX)
    ? transcriptPath.slice(0, -TRANSCRIPT_SUFFIX.length)
    : transcriptPath;
  return `${base}${SIDECAR_SUFFIX}`;
}

function appendLockPath(transcriptPath: string): string {
  return `${transcriptPath}.events.lock`;
}

/**
 * The locks a pair is replaced or deleted under: the transcript's append
 * lock, which Factory's message writer holds, and the sidecar's own, which
 * the session-settings writers hold, so neither an appended message nor a
 * saved setting lands between the hash and the rename or delete.
 */
function pairLockPaths(transcriptPath: string): [string, string] {
  return [
    appendLockPath(transcriptPath),
    `${sidecarPathFor(transcriptPath)}.lock`,
  ];
}

function isLinkSync(path: string): boolean {
  try {
    return fs.lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/**
 * Whether a transcript path is where the importer files a session,
 * `<sessionsDir>/<project folder>/<id>.jsonl`, with nothing on disk leading
 * out of the sessions folder: the project folder resolves to that folder of
 * the sessions folder, and neither file of the pair is a link. Checked again
 * at each operation on a pair, since the folders can change in between.
 */
function isInSessionsDirSync(
  sessionsDir: string,
  transcriptPath: string
): boolean {
  const projectKey = sessionProjectKey(sessionsDir, transcriptPath);
  const paths = sessionFilePathsForProjectKey({
    sessionsDir,
    projectKey,
    sessionId: basename(transcriptPath, TRANSCRIPT_SUFFIX),
  });
  if (
    projectKey === '' ||
    dirname(projectKey) !== '.' ||
    !paths ||
    resolve(paths.transcriptPath) !== resolve(transcriptPath)
  ) {
    return false;
  }
  try {
    if (
      fs.realpathSync(dirname(transcriptPath)) !==
      join(fs.realpathSync(sessionsDir), projectKey)
    ) {
      return false;
    }
  } catch (error) {
    // A folder that is not there leads nowhere: the operation finds no files.
    if (isMissingPathError(error)) return true;
    throw error;
  }
  return (
    !isLinkSync(transcriptPath) && !isLinkSync(sidecarPathFor(transcriptPath))
  );
}

/**
 * Whether a journaled write names only files the importer writes for that
 * session: its pair in the sessions folder and temporary files of its own
 * beside the transcript. Recovery reads and deletes nothing else.
 */
function isOwnWriteSync(sessionsDir: string, write: InterruptedWrite): boolean {
  const folder = dirname(write.transcriptPath);
  const tempPrefix = `.${write.factorySessionId}`;
  return (
    basename(write.transcriptPath) ===
      `${write.factorySessionId}${TRANSCRIPT_SUFFIX}` &&
    write.sidecarPath === sidecarPathFor(write.transcriptPath) &&
    write.tempPaths.every((path) => {
      const name = basename(path);
      return (
        dirname(path) === folder &&
        name.startsWith(tempPrefix) &&
        TEMP_NAME_TAIL.test(name.slice(tempPrefix.length))
      );
    }) &&
    isInSessionsDirSync(sessionsDir, write.transcriptPath)
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/**
 * Cleanup after a failed, cancelled or refused write. It never throws, so a
 * file it cannot remove does not replace the outcome being reported; a later
 * recovery finds what is left by its journal entry.
 */
async function removeQuietly(paths: readonly string[]): Promise<void> {
  const results = await Promise.allSettled(
    paths.map((path) => rm(path, { force: true }))
  );
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : []
  );
  if (failures.length > 0) {
    logWarn('[ExternalImport] Imported session files could not be cleaned up', {
      count: failures.length,
      reason: getErrorCode(failures[0]) ?? 'unknown',
    });
  }
}

/**
 * Deletes the staging files of one session beside its transcript, named as
 * `writeImportedSession` names them, except the write's own `kept`. Never
 * throws: what is left is only disk space, taken back by the next write of
 * the session.
 */
async function removeOrphanedStaging(
  folder: string,
  factorySessionId: string,
  kept: readonly string[]
): Promise<void> {
  const prefix = `.${factorySessionId}`;
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if (!isMissingPathError(error)) {
      logWarn('[ExternalImport] Imported session folder could not be listed', {
        reason: getErrorCode(error) ?? 'unknown',
      });
    }
    return;
  }
  const orphans = names
    .filter(
      (name) =>
        name.startsWith(prefix) &&
        TEMP_NAME_TAIL.test(name.slice(prefix.length))
    )
    .map((name) => join(folder, name))
    .filter((path) => !kept.includes(path));
  if (orphans.length > 0) await removeQuietly(orphans);
}

/**
 * Creates a temporary file, fills it with `fill`, flushes it and gives it
 * `mtime`. The file is new and private: it fails if anything is there.
 * Returns what `fill` returned and the modification time the file got,
 * which a file system with coarser times keeps other than asked.
 */
async function writeTempFile<T>(
  path: string,
  fill: (handle: FileHandle) => Promise<T>,
  mtime: Date
): Promise<{ filled: T; mtimeMs: number }> {
  const handle = await open(path, 'wx', TEMP_FILE_MODE);
  let filled: T;
  try {
    filled = await fill(handle);
    await handle.sync();
  } catch (error) {
    await handle.close().catch((closeError: unknown) => {
      logWarn('[ExternalImport] Temporary session file could not be closed', {
        reason: getErrorCode(closeError) ?? 'unknown',
      });
    });
    throw error;
  }
  await handle.close();
  await utimes(path, mtime, mtime);
  return { filled, mtimeMs: (await stat(path)).mtimeMs };
}

/**
 * The size of a prepared transcript and its first problem, each line
 * serialized, checked and let go in turn. Past the limit, lines are only
 * counted, so a session that is too large reports its whole size.
 */
function* checkTranscript(
  pair: PreparedPair,
  limitBytes: number
): WorkSteps<{ sizeBytes: number; problem: PairProblem | undefined }> {
  const validator = createPairValidator();
  let sizeBytes = 0;
  for (const line of transcriptLines(pair)) {
    yield;
    sizeBytes += Buffer.byteLength(line, 'utf8') + 1;
    if (sizeBytes <= limitBytes) validator.line(line);
  }
  return {
    sizeBytes,
    problem:
      sizeBytes > limitBytes ? undefined : validator.finish(pair.sidecar),
  };
}

/**
 * Writes a prepared transcript into an open file a chunk of lines at a time,
 * hashing the bytes as they are written: the whole file, and the part after
 * the header line, which a rename rewrites.
 */
async function writeTranscript(
  handle: FileHandle,
  pair: PreparedPair
): Promise<{ sizeBytes: number; sha256: string; bodySha256: string }> {
  const whole = createHash('sha256');
  const body = createHash('sha256');
  let sizeBytes = 0;
  let chunk: string[] = [];
  let chunkChars = 0;
  const flush = async (inBody: boolean): Promise<void> => {
    const bytes = Buffer.from(chunk.join(''), 'utf8');
    chunk = [];
    chunkChars = 0;
    whole.update(bytes);
    if (inBody) body.update(bytes);
    sizeBytes += bytes.length;
    await handle.writeFile(bytes);
  };
  let isHeader = true;
  for (const line of transcriptLines(pair)) {
    chunk.push(line, '\n');
    chunkChars += line.length + 1;
    if (isHeader) {
      await flush(false);
      isHeader = false;
    } else if (chunkChars >= WRITE_CHUNK_CHARS) {
      await flush(true);
    }
  }
  if (chunk.length > 0) await flush(true);
  return {
    sizeBytes,
    sha256: whole.digest('hex'),
    bodySha256: body.digest('hex'),
  };
}

/** The SHA-256 of the first `length` bytes, hashed in slices with the event loop let in between. */
async function sha256OfPrefix(bytes: Buffer, length: number): Promise<string> {
  const hash = createHash('sha256');
  for (let start = 0; start < length; start += HASH_SLICE_BYTES) {
    if (start > 0) {
      await new Promise<void>((done) => {
        setImmediate(done);
      });
    }
    hash.update(
      bytes.subarray(start, Math.min(start + HASH_SLICE_BYTES, length))
    );
  }
  return hash.digest('hex');
}

function readFileIfPresentSync(path: string): Buffer | undefined {
  try {
    return fs.readFileSync(path);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

function fileSha256Sync(path: string): string | undefined {
  const bytes = readFileIfPresentSync(path);
  return bytes === undefined ? undefined : sha256Hex(bytes);
}

async function readFileIfPresent(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/** `fileSha256Sync` without holding the event loop. */
async function fileSha256(path: string): Promise<string | undefined> {
  const bytes = await readFileIfPresent(path);
  return bytes === undefined
    ? undefined
    : await sha256OfPrefix(bytes, bytes.length);
}

/** A file's inode, size, and modification and change times: any write to it changes `key`. */
interface FileStamp {
  key: string;
  ctimeNs: bigint;
}

function fileStampOf(stats: fs.BigIntStats): FileStamp {
  return {
    key: `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    ctimeNs: stats.ctimeNs,
  };
}

function fileStampSync(path: string): FileStamp | undefined {
  try {
    return fileStampOf(fs.lstatSync(path, { bigint: true }));
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/** One file of the pair a rebuild replaces, stamped and then hashed; both undefined when it is missing. */
interface HashedFile {
  stamp: FileStamp | undefined;
  sha256: string | undefined;
}

/**
 * The pair a rebuild replaces, hashed without holding the event loop once
 * the rebuild staged its own files, and the change time the file system
 * gave the staged transcript just before.
 */
interface HashedPair {
  transcript: HashedFile;
  sidecar: HashedFile;
  stagedCtimeNs: bigint;
}

async function hashFile(path: string): Promise<HashedFile> {
  let stamp: FileStamp | undefined;
  try {
    stamp = fileStampOf(await lstat(path, { bigint: true }));
  } catch (error) {
    if (isMissingPathError(error))
      return { stamp: undefined, sha256: undefined };
    throw error;
  }
  return {
    stamp,
    sha256: stamp === undefined ? undefined : await fileSha256(path),
  };
}

async function hashReplacedPair(
  transcriptPath: string,
  sidecarPath: string,
  stagedTranscript: string
): Promise<HashedPair> {
  const staged = await lstat(stagedTranscript, { bigint: true });
  return {
    transcript: await hashFile(transcriptPath),
    sidecar: await hashFile(sidecarPath),
    stagedCtimeNs: staged.ctimeNs,
  };
}

/**
 * A file's SHA-256 inside the pair's locks: the one hashed before them while
 * the file's stamp is unchanged and the file last changed before the rebuild
 * staged its files, else the file read again. A write after the stamp was
 * taken comes after that staging on the file system's own clock, so it
 * changes the stamp however coarse that clock is; the change time rules out
 * a write in the same tick as the stamp.
 */
function lockedSha256Sync(
  path: string,
  hashed: HashedFile | undefined,
  stagedCtimeNs: bigint | undefined
): string | undefined {
  if (hashed !== undefined && stagedCtimeNs !== undefined) {
    const now = fileStampSync(path);
    if (
      now?.key === hashed.stamp?.key &&
      (now === undefined || now.ctimeNs < stagedCtimeNs)
    ) {
      return hashed.sha256;
    }
  }
  return fileSha256Sync(path);
}

/** The transcript after its first line, the header that a rename rewrites. */
function transcriptBody(transcript: Buffer): Buffer {
  const start = transcript.indexOf('\n') + 1;
  return start === 0 ? Buffer.alloc(0) : transcript.subarray(start);
}

/**
 * Untouched means byte-identical to what was written; the transcript decides
 * Missing. A transcript whose rows differ was continued; one whose header
 * alone differs, as a rename leaves it, counts as changed with the sidecar.
 */
function pairStateSync(written: WrittenPair): PairState {
  const transcript = readFileIfPresentSync(written.transcriptPath);
  if (transcript === undefined) return PairState.Missing;
  const asWritten = sha256Hex(transcript) === written.transcriptSha256;
  if (
    !asWritten &&
    sha256Hex(transcriptBody(transcript)) !== written.transcriptBodySha256
  ) {
    return PairState.Continued;
  }
  const sidecar = fileSha256Sync(sidecarPathFor(written.transcriptPath));
  return asWritten && sidecar === written.sidecarSha256
    ? PairState.Untouched
    : PairState.Changed;
}

/** `pairStateSync` without holding the event loop. */
async function pairState(written: WrittenPair): Promise<PairState> {
  const transcript = await readFileIfPresent(written.transcriptPath);
  if (transcript === undefined) return PairState.Missing;
  const asWritten =
    (await sha256OfPrefix(transcript, transcript.length)) ===
    written.transcriptSha256;
  if (!asWritten) {
    const body = transcriptBody(transcript);
    if (
      (await sha256OfPrefix(body, body.length)) !== written.transcriptBodySha256
    ) {
      return PairState.Continued;
    }
  }
  const sidecar = await fileSha256(sidecarPathFor(written.transcriptPath));
  return asWritten && sidecar === written.sidecarSha256
    ? PairState.Untouched
    : PairState.Changed;
}

/**
 * Whether a pair about to be replaced changed in Factory, by the hashes of
 * its files. A file that is gone holds nothing that could be lost, so only
 * one whose bytes differ counts.
 */
function replacedPairDiffers(
  replace: WrittenPair,
  transcript: string | undefined,
  sidecar: string | undefined
): boolean {
  return (
    (transcript !== undefined && transcript !== replace.transcriptSha256) ||
    (sidecar !== undefined && sidecar !== replace.sidecarSha256)
  );
}

/** `replacedPairDiffers` of the files as they are now, using `hashed` where it still holds. */
function replacedPairChangedSync(
  transcriptPath: string,
  sidecarPath: string,
  replace: WrittenPair,
  hashed: HashedPair | undefined
): boolean {
  return replacedPairDiffers(
    replace,
    lockedSha256Sync(transcriptPath, hashed?.transcript, hashed?.stagedCtimeNs),
    lockedSha256Sync(sidecarPath, hashed?.sidecar, hashed?.stagedCtimeNs)
  );
}

/**
 * Compares a written pair with what is on disk. `fast`, for listing,
 * compares the transcript's size and modification time, and reads any
 * difference as a continuation, then hashes the small sidecar alone;
 * otherwise both files are hashed. A pair outside the sessions folder is not
 * read.
 */
export async function checkPair(
  written: WrittenPair,
  options: { fast: boolean; sessionsDir: string }
): Promise<PairState> {
  if (!isInSessionsDirSync(options.sessionsDir, written.transcriptPath)) {
    return PairState.OutsideSessions;
  }
  if (!options.fast) return await pairState(written);
  try {
    const stats = await stat(written.transcriptPath);
    if (stats.size !== written.sizeBytes || stats.mtimeMs !== written.mtimeMs) {
      return PairState.Continued;
    }
  } catch (error) {
    if (isMissingPathError(error)) return PairState.Missing;
    throw error;
  }
  return (await fileSha256(sidecarPathFor(written.transcriptPath))) ===
    written.sidecarSha256
    ? PairState.Untouched
    : PairState.Changed;
}

/** `checkPair`, with a pair that cannot be checked counted as continued, so it is left alone. */
export async function checkPairOrChanged(
  written: WrittenPair,
  options: { fast: boolean; sessionsDir: string }
): Promise<PairState> {
  try {
    return await checkPair(written, options);
  } catch (error) {
    logWarn('[ExternalImport] Imported session could not be checked', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return PairState.Continued;
  }
}

/**
 * Deletes a pair the importer wrote, under its locks, and only when both
 * files are still byte-identical to what was written, or when
 * `includeChanged` says the user chose to delete one whose header or sidecar
 * alone changed. A continued pair, or one outside the sessions folder, is
 * never deleted, nor one `mayDelete` refuses inside the locks
 * (`SessionOpen`). Returns the state the pair was found in.
 */
export async function deleteImportedPair(
  written: WrittenPair,
  options: {
    sessionsDir: string;
    includeChanged?: boolean;
    mayDelete?: () => boolean;
  }
): Promise<PairState> {
  if (!isInSessionsDirSync(options.sessionsDir, written.transcriptPath)) {
    return PairState.OutsideSessions;
  }
  const sidecarPath = sidecarPathFor(written.transcriptPath);
  if (
    !(await pathExists(written.transcriptPath)) &&
    !(await pathExists(sidecarPath))
  ) {
    return PairState.Missing;
  }
  return withFileLockSyncSection(pairLockPaths(written.transcriptPath), () => {
    const state = isInSessionsDirSync(
      options.sessionsDir,
      written.transcriptPath
    )
      ? pairStateSync(written)
      : PairState.OutsideSessions;
    if (state === PairState.Missing) {
      // A removal stopped between its two deletes leaves the sidecar beside
      // no transcript, which refuses every later import of the session as
      // `target_exists`; one Factory never edited is the importer's own.
      if (
        fileSha256Sync(sidecarPath) === written.sidecarSha256 &&
        options.mayDelete?.() !== false
      ) {
        fs.rmSync(sidecarPath, { force: true });
      }
      return state;
    }
    const deletable =
      state === PairState.Untouched ||
      (state === PairState.Changed && options.includeChanged === true);
    if (deletable && options.mayDelete && !options.mayDelete()) {
      return PairState.SessionOpen;
    }
    if (deletable) {
      // The transcript goes first, so no reader sees it without its tags.
      fs.rmSync(written.transcriptPath, { force: true });
      fs.rmSync(sidecarPathFor(written.transcriptPath), { force: true });
    }
    return state;
  });
}

/**
 * Publishes the temporary files: the sidecar first and the transcript second,
 * so no reader sees a transcript without its tags. Both happen under the
 * pair's locks, with every check repeated inside them: a replacement only
 * over the untouched pair of a session `mayReplace` still allows, so a
 * message or setting Factory saves meanwhile is never lost; a new session
 * only where neither file is there yet. `ownsPublication` is asked last, so
 * a run whose lease was taken over while it waited publishes nothing. A
 * cancel while the locks are awaited, or a folder that no longer stays in the
 * sessions folder, publishes nothing either.
 */
async function publishPair(input: {
  sidecar: string;
  temp: { transcript: string; sidecar: string };
  sessionsDir: string;
  transcriptPath: string;
  sidecarPath: string;
  replace: WrittenPair | undefined;
  /** With `replace`: the pair as it was hashed before the locks. */
  replaced: HashedPair | undefined;
  mayReplace: (() => boolean) | undefined;
  ownsPublication: (() => boolean) | undefined;
  signal: AbortSignal;
}): Promise<
  'published' | 'changed' | 'cancelled' | 'outside' | 'exists' | 'open'
> {
  const { sidecar, temp, sessionsDir, transcriptPath, sidecarPath, replace } =
    input;
  const { signal } = input;
  try {
    // What a rename that reported an error is confirmed against. The
    // transcript is never held as one string, so its staged bytes are read
    // back once here, before the locks are waited for.
    const transcript = await readFile(temp.transcript);
    return await withFileLockSyncSection(
      pairLockPaths(transcriptPath),
      () => {
        if (signal.aborted) return 'cancelled';
        if (!isInSessionsDirSync(sessionsDir, transcriptPath)) {
          return 'outside';
        }
        if (replace) {
          if (
            replacedPairChangedSync(
              transcriptPath,
              sidecarPath,
              replace,
              input.replaced
            )
          ) {
            return 'changed';
          }
          if (input.mayReplace?.() === false) return 'open';
        } else if (
          fs.existsSync(transcriptPath) ||
          fs.existsSync(sidecarPath)
        ) {
          return 'exists';
        }
        if (input.ownsPublication?.() === false) return 'cancelled';
        renameStoreSync(
          temp.sidecar,
          sidecarPath,
          sidecar,
          PublishingRename.StoreSave
        );
        try {
          renameStoreSync(
            temp.transcript,
            transcriptPath,
            transcript,
            PublishingRename.StoreSave
          );
        } catch (error) {
          // A new sidecar with no transcript is not a session; it would only
          // block the next try.
          if (!replace) fs.rmSync(sidecarPath, { force: true });
          throw error;
        }
        return 'published';
      },
      { signal }
    );
  } catch (error) {
    if (signal.aborted) return 'cancelled';
    throw error;
  }
}

/**
 * Settles a write whose intent has no result, under the pair's locks. The
 * sidecar is put in place before the transcript, so a write can stop with
 * its sidecar published and its transcript still under its temporary name;
 * that transcript is put in place when the one there is absent or still the
 * one being replaced. A transcript that starts with the bytes the write
 * published counts as written, whatever its sidecar holds: Factory may have
 * opened and continued the session, or saved a setting, before recovery
 * ran. Otherwise the write's temporary files are
 * deleted, and so is a sidecar it published beside no transcript, which
 * would refuse the next write as `target_exists`. A file that cannot be read
 * throws, so the write is left for a later recovery.
 */
export async function settleInterruptedWrite(
  sessionsDir: string,
  write: InterruptedWrite
): Promise<InterruptedWriteState> {
  if (!isOwnWriteSync(sessionsDir, write)) return InterruptedWriteState.NotOwn;
  if (!(await pathExists(dirname(write.transcriptPath)))) {
    return InterruptedWriteState.NotWritten;
  }
  return withFileLockSyncSection(pairLockPaths(write.transcriptPath), () => {
    if (!isOwnWriteSync(sessionsDir, write)) {
      return InterruptedWriteState.NotOwn;
    }
    const sidecar = fileSha256Sync(write.sidecarPath);
    const onDisk = readFileIfPresentSync(write.transcriptPath);
    let transcript = onDisk === undefined ? undefined : sha256Hex(onDisk);
    const writtenBytes = write.ledger?.written?.sizeBytes;
    if (
      onDisk !== undefined &&
      writtenBytes !== undefined &&
      onDisk.length > writtenBytes &&
      sha256Hex(onDisk.subarray(0, writtenBytes)) === write.transcriptSha256
    ) {
      transcript = write.transcriptSha256;
    }
    const tempTranscript = write.tempPaths.find((path) =>
      path.endsWith(TRANSCRIPT_TEMP_SUFFIX)
    );
    if (
      sidecar === write.sidecarSha256 &&
      transcript !== write.transcriptSha256 &&
      (transcript === undefined ||
        transcript === write.replacing?.transcriptSha256) &&
      tempTranscript !== undefined
    ) {
      const staged = readFileIfPresentSync(tempTranscript);
      if (
        staged !== undefined &&
        sha256Hex(staged) === write.transcriptSha256
      ) {
        renameStoreSync(
          tempTranscript,
          write.transcriptPath,
          staged,
          PublishingRename.StoreSave
        );
        transcript = write.transcriptSha256;
      }
    }
    for (const path of write.tempPaths) fs.rmSync(path, { force: true });
    // The transcript is put in place after the sidecar, so one that carries
    // the write's bytes proves the pair was published; a sidecar that
    // differs then holds a setting Factory saved since, and is kept.
    if (transcript === write.transcriptSha256) {
      return InterruptedWriteState.Written;
    }
    if (transcript === undefined && sidecar === write.sidecarSha256) {
      fs.rmSync(write.sidecarPath, { force: true });
    }
    return InterruptedWriteState.NotWritten;
  });
}

/** A session whose two temporary files are complete and flushed. */
interface StagedSession {
  transcriptPath: string;
  sidecarPath: string;
  temp: { transcript: string; sidecar: string };
  tempPaths: string[];
  sidecar: string;
  sidecarSha256: string;
  transcriptSha256: string;
  transcriptBodySha256: string;
  sizeBytes: number;
  filedUnder: string;
  title: string;
  loss: PreparedPair['loss'];
  flags: PreparedPair['flags'];
  /** The modification time the staged transcript got, which its rename keeps. */
  mtimeMs: number;
  messageCount: number;
  /** With `replace`: the pair being replaced, hashed once the files were staged. */
  replaced: HashedPair | undefined;
}

/**
 * Normalizes the session and renders the record in steps, checks the
 * transcript line by line, and streams it into its temporary file beside
 * the sidecar's. The prepared rows stay inside this call, so they can be let
 * go once the files are written.
 */
async function stageImportedSession(
  params: WriteSessionParams
): Promise<{ outcome: WriteSessionOutcome } | { staged: StagedSession }> {
  const { signal } = params;
  const prepared = await runStepsYielding(
    prepareImportedPair({
      session: params.session,
      sessionKey: params.sessionKey,
      identity: params.identity,
      factorySessionId: params.factorySessionId,
      homeDir: params.host.homeDir(),
      importedAtMs: params.importedAtMs,
      ...(params.replace && params.replaceFiledUnder !== undefined
        ? { filedUnder: params.replaceFiledUnder }
        : {}),
    })
  );
  const limitBytes = params.maxTranscriptBytes ?? MAX_TRANSCRIPT_BYTES;
  const checked = await runStepsYielding(checkTranscript(prepared, limitBytes));
  if (checked.sizeBytes > limitBytes) {
    return {
      outcome: {
        kind: WriteOutcomeKind.Failed,
        reason: ExternalImportReasonCode.TooLarge,
        stage: ExternalImportItemStage.Converting,
        detail: { sizeBytes: checked.sizeBytes, limitBytes },
      },
    };
  }
  if (checked.problem) {
    logWarn('[ExternalImport] Imported session failed its check', {
      reason: checked.problem,
    });
    return {
      outcome: failed(
        ExternalImportReasonCode.ValidationFailed,
        ExternalImportItemStage.Validating
      ),
    };
  }
  if (signal.aborted) {
    return {
      outcome: failed(
        ExternalImportReasonCode.Cancelled,
        ExternalImportItemStage.Validating
      ),
    };
  }

  // A rebuild stays where the pair is, so a folder the source now resolves
  // differently never leaves the old pair behind beside a new one.
  const transcriptPath = params.replace
    ? replacedTranscriptPath(params.replace, params.factorySessionId)
    : transcriptPathFor(
        params.sessionsDir,
        prepared.filedUnder,
        params.factorySessionId
      );
  if (transcriptPath === undefined) {
    return {
      outcome: failed(
        ExternalImportReasonCode.WriteFailed,
        ExternalImportItemStage.Writing
      ),
    };
  }
  const sidecarPath = sidecarPathFor(transcriptPath);
  const sidecarSha256 = sha256Hex(prepared.sidecar);
  const tempBase = join(
    dirname(transcriptPath),
    `.${params.factorySessionId}.${randomUUID()}`
  );
  const temp = {
    transcript: `${tempBase}.transcript${TEMP_FILE_SUFFIX}`,
    sidecar: `${tempBase}.sidecar${TEMP_FILE_SUFFIX}`,
  };
  const tempPaths = [temp.sidecar, temp.transcript];

  let transcript: Awaited<ReturnType<typeof writeTranscript>>;
  let mtimeMs: number;
  let replaced: HashedPair | undefined;
  try {
    // Checked before the folder is made, so nothing is made outside the
    // sessions folder, and again after, since the folder may have been there.
    if (!isInSessionsDirSync(params.sessionsDir, transcriptPath)) {
      return { outcome: outsideSessionsFolder() };
    }
    await mkdir(dirname(transcriptPath), { recursive: true });
    if (!isInSessionsDirSync(params.sessionsDir, transcriptPath)) {
      return { outcome: outsideSessionsFolder() };
    }
    if (
      !params.replace &&
      ((await pathExists(transcriptPath)) || (await pathExists(sidecarPath)))
    ) {
      return {
        outcome: failed(
          ExternalImportReasonCode.TargetExists,
          ExternalImportItemStage.Writing
        ),
      };
    }
    const mtime = new Date(prepared.lastActivityMs);
    await writeTempFile(
      temp.sidecar,
      (handle) => handle.writeFile(prepared.sidecar, 'utf8'),
      mtime
    );
    ({ filled: transcript, mtimeMs } = await writeTempFile(
      temp.transcript,
      (handle) => writeTranscript(handle, prepared),
      mtime
    ));
    replaced = params.replace
      ? await hashReplacedPair(transcriptPath, sidecarPath, temp.transcript)
      : undefined;
    // With the pair absent, or still the one being replaced, no earlier
    // write of this session got as far as its first rename, so its staging
    // files are what recovery would delete anyway: leftovers of a process
    // that stopped before its intent was journaled, which no recovery finds.
    if (
      !params.replace ||
      !replacedPairDiffers(
        params.replace,
        replaced?.transcript.sha256,
        replaced?.sidecar.sha256
      )
    ) {
      await removeOrphanedStaging(
        dirname(transcriptPath),
        params.factorySessionId,
        tempPaths
      );
    }
  } catch (error) {
    await removeQuietly(tempPaths);
    logWarn('[ExternalImport] Imported session files could not be written', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return { outcome: writeFailure(error) };
  }
  return {
    staged: {
      transcriptPath,
      sidecarPath,
      temp,
      tempPaths,
      sidecar: prepared.sidecar,
      sidecarSha256,
      transcriptSha256: transcript.sha256,
      transcriptBodySha256: transcript.bodySha256,
      sizeBytes: transcript.sizeBytes,
      filedUnder: prepared.filedUnder,
      title: prepared.title,
      loss: prepared.loss,
      flags: prepared.flags,
      mtimeMs,
      messageCount: prepared.rows.length,
      replaced,
    },
  };
}

/**
 * Writes one imported session: normalizes it, renders the record, checks
 * the pair while serializing it, streams both files under temporary names,
 * reports the intent, renames them into place and reads them back. Whether
 * to write is the job's decision, and so is telling the session index
 * afterwards.
 */
export async function writeImportedSession(
  params: WriteSessionParams
): Promise<WriteSessionOutcome> {
  const { signal } = params;
  if (signal.aborted) {
    return failed(
      ExternalImportReasonCode.Cancelled,
      ExternalImportItemStage.Converting
    );
  }
  const stagedOrOutcome = await stageImportedSession(params);
  if ('outcome' in stagedOrOutcome) return stagedOrOutcome.outcome;
  const { staged } = stagedOrOutcome;
  const { transcriptPath, sidecarPath, temp, tempPaths } = staged;
  const { transcriptSha256, transcriptBodySha256, sidecarSha256, sizeBytes } =
    staged;
  if (signal.aborted) {
    await removeQuietly(tempPaths);
    return failed(
      ExternalImportReasonCode.Cancelled,
      ExternalImportItemStage.Writing
    );
  }

  const written: WrittenPair = {
    transcriptPath,
    transcriptSha256,
    transcriptBodySha256,
    sidecarSha256,
    sizeBytes,
    mtimeMs: staged.mtimeMs,
    messageCount: staged.messageCount,
    title: staged.title,
  };
  const writtenOutcome = (mtimeMs: number): WriteSessionOutcome => ({
    kind: WriteOutcomeKind.Written,
    written: { ...written, mtimeMs },
    filedUnder: staged.filedUnder,
    loss: staged.loss,
    flags: staged.flags,
  });
  try {
    await params.onIntent({
      transcriptPath,
      sidecarPath,
      transcriptSha256,
      sidecarSha256,
      tempPaths,
      written,
      filedUnder: staged.filedUnder,
      loss: staged.loss,
      flags: staged.flags,
      ...(params.replace
        ? {
            replacing: {
              transcriptSha256: params.replace.transcriptSha256,
              sidecarSha256: params.replace.sidecarSha256,
            },
          }
        : {}),
    });
  } catch (error) {
    await removeQuietly(tempPaths);
    throw error;
  }

  try {
    const published = await publishPair({
      sidecar: staged.sidecar,
      temp,
      sessionsDir: params.sessionsDir,
      transcriptPath,
      sidecarPath,
      replace: params.replace,
      replaced: staged.replaced,
      mayReplace: params.mayReplace,
      ownsPublication: params.ownsPublication,
      signal,
    });
    if (published !== 'published') await removeQuietly(tempPaths);
    if (published === 'changed') return { kind: WriteOutcomeKind.Changed };
    if (published === 'exists') {
      return failed(
        ExternalImportReasonCode.TargetExists,
        ExternalImportItemStage.Writing
      );
    }
    if (published === 'open') {
      return failed(
        ExternalImportReasonCode.SessionOpen,
        ExternalImportItemStage.Writing
      );
    }
    if (published === 'cancelled') {
      return failed(
        ExternalImportReasonCode.Cancelled,
        ExternalImportItemStage.Writing
      );
    }
    if (published === 'outside') return outsideSessionsFolder();
  } catch (error) {
    await removeQuietly(tempPaths);
    logWarn('[ExternalImport] Imported session files could not be renamed', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return writeFailure(error);
  }

  let readBack: { transcript: Buffer; sidecar: string; stats: fs.Stats };
  try {
    const [transcript, sidecar, stats] = await Promise.all([
      readFile(transcriptPath),
      readFile(sidecarPath, 'utf8'),
      stat(transcriptPath),
    ]);
    readBack = { transcript, sidecar, stats };
  } catch (error) {
    // Both renames landed, so the pair is published whatever the read-back
    // says, and only a written result puts it in the ledger. The rename
    // kept the staged transcript's time.
    logWarn('[ExternalImport] Imported session could not be read back', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return writtenOutcome(staged.mtimeMs);
  }
  // The renames are atomic and landed, and the locks are released: whatever
  // differs now is Factory's own edit since (an appended message, a rename
  // rewriting line 1, a saved setting), so it is kept, and the pair then
  // reads as changed in Factory, which is what it is.
  const startsAsWritten =
    readBack.transcript.length >= sizeBytes &&
    (await sha256OfPrefix(readBack.transcript, sizeBytes)) === transcriptSha256;
  if (!startsAsWritten) {
    logWarn(
      '[ExternalImport] Imported session changed before it was read back',
      {
        reason: 'read_back_mismatch',
      }
    );
  }
  const unchanged =
    startsAsWritten &&
    readBack.transcript.length === sizeBytes &&
    readBack.sidecar === staged.sidecar;

  return writtenOutcome(unchanged ? readBack.stats.mtimeMs : staged.mtimeMs);
}
