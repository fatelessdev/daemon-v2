import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readlink,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  ExternalImportReasonCode,
  type ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';

import { SourceReadRefusal } from '../errors';

import type { ReadOnlySourceFs, SourceEntryStat, SourceRoot } from '../types';
import type { SourceReadPolicy, SourceReadRefusalReason } from './types';

const DEFAULT_TIMEOUT_MS = 30_000;
const CHUNK_BYTES = 64 * 1024;
// The same bound as the operating system's own link resolution.
const MAX_LINK_HOPS = 40;
/**
 * O_NOFOLLOW refuses a last segment that became a link after it was checked.
 * O_NONBLOCK lets a FIFO open at once instead of holding a threadpool thread
 * until a writer appears; the descriptor check below then refuses it, and it
 * changes nothing for a regular file. Windows has neither flag. Each flag is
 * its own bit and O_RDONLY is 0, so their sum is their union. Read at call
 * time, not at load: suites that mock node:fs without `constants` load this
 * module transitively.
 */
function openFlags(): number {
  return (
    (fsConstants.O_NOFOLLOW ?? 0) +
    (fsConstants.O_NONBLOCK ?? 0) +
    fsConstants.O_RDONLY
  );
}

/** Throws when the run was cancelled; adapters call it in every loop. */
export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new SourceReadRefusal(ExternalImportReasonCode.Cancelled);
  }
}

/** Whether `error` ends the read because the run was cancelled. */
export function isCancellation(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof SourceReadRefusal &&
      error.reason === ExternalImportReasonCode.Cancelled)
  );
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/** The path below `base`, or undefined when `target` is not inside it. */
function within(base: string, target: string): string | undefined {
  const rel = relative(base, target);
  if (rel === '') return '';
  if (rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return toPosix(rel);
}

export function errnoReason(error: unknown): SourceReadRefusalReason {
  if (isMissingPathError(error)) return ExternalImportReasonCode.NotFound;
  const code = getErrorCode(error);
  if (code === 'EACCES' || code === 'EPERM') {
    return ExternalImportReasonCode.PermissionDenied;
  }
  // O_NOFOLLOW on a last segment that became a link after it was checked.
  if (code === 'ELOOP') return ExternalImportReasonCode.LinkRefused;
  return ExternalImportReasonCode.Unreadable;
}

/**
 * Closes a read-only handle without letting a close failure replace the
 * error or result of the read it served.
 */
async function closeHandle(handle: FileHandle): Promise<void> {
  try {
    await handle.close();
  } catch (error) {
    logWarn('[ExternalImport] Source file handle could not be closed', {
      reason: getErrorCode(error) ?? 'unknown',
    });
  }
}

/**
 * Closes a handle once a read is done with it. Node's close waits for the
 * handle's pending operations, so after one timed out the close is left to
 * finish when that operation does, instead of holding back the refusal.
 */
async function closeAfter(handle: FileHandle, failure: unknown): Promise<void> {
  const closing = closeHandle(handle);
  if (
    !(failure instanceof SourceReadRefusal) ||
    failure.reason !== ExternalImportReasonCode.TimedOut
  ) {
    await closing;
  }
}

function toStat(entry: {
  isFile(): boolean;
  isDirectory(): boolean;
  size: number;
  mtimeMs: number;
}): SourceEntryStat {
  return {
    isFile: entry.isFile(),
    isDirectory: entry.isDirectory(),
    sizeBytes: entry.size,
    mtimeMs: entry.mtimeMs,
  };
}

/** Which file system object a path named when it was checked. */
interface Identity {
  dev: bigint;
  ino: bigint;
}

interface Resolved {
  real: string;
  realRel: string;
  linked: boolean;
  /** The last part's identity; undefined when the walk ended at the root. */
  identity: Identity | undefined;
}

interface Checked extends Resolved {
  rel: string;
}

/**
 * The read layer every adapter and setup reader goes through. It applies the
 * root rule and the link rule before it opens, lists or measures anything,
 * and it never writes, renames, locks or deletes.
 */
export function createReadOnlySourceFs(options: {
  policies: Readonly<Record<ExternalImportSource, SourceReadPolicy>>;
  timeoutMs?: number;
}): ReadOnlySourceFs {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // A read that does not return (a stopped WSL distribution, a network home)
  // fails the item; the underlying call is abandoned, not awaited.
  async function deadline<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new SourceReadRefusal(ExternalImportReasonCode.TimedOut)),
        timeoutMs
      );
    });
    try {
      return await Promise.race([work, expired]);
    } catch (error) {
      if (error instanceof SourceReadRefusal) throw error;
      throw new SourceReadRefusal(errnoReason(error), { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  function policyOf(root: SourceRoot): SourceReadPolicy {
    return options.policies[root.source];
  }

  function neverOpenPatterns(root: SourceRoot): readonly RegExp[] {
    const own = policyOf(root).neverOpen;
    if (root.neverOpenOf === undefined || root.neverOpenOf.length === 0) {
      return own;
    }
    return [
      own,
      ...root.neverOpenOf.map((source) => options.policies[source].neverOpen),
    ].flat();
  }

  function isNeverOpen(root: SourceRoot, rel: string): boolean {
    const lower = rel.toLowerCase();
    return neverOpenPatterns(root).some(
      (pattern) => pattern.test(rel) || pattern.test(lower)
    );
  }

  /**
   * Resolves `rel` one part at a time from the root's real path. Each part,
   * and the place each link names, passes the root rule and the never-open
   * lists before anything there is measured or followed, so a link into a
   * never-open folder is refused without touching that folder.
   */
  async function resolveInRoot(
    root: SourceRoot,
    rel: string
  ): Promise<Resolved> {
    const pending = rel === '' ? [] : rel.split('/');
    let current = root.realPath;
    let currentRel = '';
    let linked = false;
    let identity: Identity | undefined;
    let hops = 0;
    for (;;) {
      const part = pending.shift();
      if (part === undefined) break;
      const nextRel = currentRel === '' ? part : `${currentRel}/${part}`;
      if (isNeverOpen(root, nextRel)) {
        throw new SourceReadRefusal(
          linked
            ? ExternalImportReasonCode.LinkRefused
            : ExternalImportReasonCode.OutsideRoot
        );
      }
      const next = join(current, part);
      const entry = await deadline(lstat(next, { bigint: true }));
      if (!entry.isSymbolicLink()) {
        current = next;
        currentRel = nextRel;
        identity = { dev: entry.dev, ino: entry.ino };
        continue;
      }
      hops += 1;
      if (hops > MAX_LINK_HOPS) {
        throw new SourceReadRefusal(ExternalImportReasonCode.LinkRefused);
      }
      linked = true;
      const target = resolve(current, await deadline(readlink(next)));
      const targetRel =
        within(root.realPath, target) ?? within(root.path, target);
      if (targetRel === undefined) {
        throw new SourceReadRefusal(ExternalImportReasonCode.OutsideRoot);
      }
      // The target's parts are walked again from the root, then the rest.
      pending.unshift(...(targetRel === '' ? [] : targetRel.split('/')));
      current = root.realPath;
      currentRel = '';
      identity = undefined;
    }
    return { real: current, realRel: currentRel, linked, identity };
  }

  async function check(root: SourceRoot, path: string): Promise<Checked> {
    if (!isAbsolute(path)) {
      throw new SourceReadRefusal(ExternalImportReasonCode.OutsideRoot);
    }
    const given = resolve(path);
    const rel = within(root.path, given) ?? within(root.realPath, given);
    if (rel === undefined || isNeverOpen(root, rel)) {
      throw new SourceReadRefusal(ExternalImportReasonCode.OutsideRoot);
    }
    const resolved = await resolveInRoot(root, rel);
    return {
      ...resolved,
      rel,
      linked: resolved.linked || resolved.realRel !== rel,
    };
  }

  async function checkFile(root: SourceRoot, path: string): Promise<Checked> {
    const checked = await check(root, path);
    const { allowFiles } = policyOf(root);
    const entry = allowFiles.findIndex((pattern) => pattern.test(checked.rel));
    if (entry < 0) {
      throw new SourceReadRefusal(ExternalImportReasonCode.OutsideRoot);
    }
    if (!allowFiles[entry]!.test(checked.realRel)) {
      throw new SourceReadRefusal(ExternalImportReasonCode.LinkRefused);
    }
    return checked;
  }

  async function openChecked(root: SourceRoot, path: string) {
    const { real, identity } = await checkFile(root, path);
    const opening = open(real, openFlags());
    let abandoned = false;
    // Attached before the race, so it runs as soon as the handle arrives: a
    // handle that arrives after the deadline gave up on it is closed here,
    // because no caller will ever hold it.
    void opening.then(
      (late) => {
        if (abandoned) void closeHandle(late);
      },
      () => undefined
    );
    let handle: FileHandle;
    try {
      handle = await deadline(opening);
    } catch (error) {
      abandoned = true;
      throw error;
    }
    try {
      const entry = await deadline(handle.stat({ bigint: true }));
      // O_NOFOLLOW guards only the last part: a folder swapped for a link
      // after the check leads the open elsewhere, so the descriptor must be
      // the file the check reached.
      if (
        identity !== undefined &&
        (entry.dev !== identity.dev || entry.ino !== identity.ino)
      ) {
        throw new SourceReadRefusal(ExternalImportReasonCode.LinkRefused);
      }
      if (identity === undefined || !entry.isFile()) {
        throw new SourceReadRefusal(ExternalImportReasonCode.Unreadable);
      }
      return { handle, size: Number(entry.size) };
    } catch (error) {
      await closeAfter(handle, error);
      throw error;
    }
  }

  async function* chunks(
    root: SourceRoot,
    path: string,
    signal: AbortSignal,
    maxBytes = Number.POSITIVE_INFINITY
  ): AsyncGenerator<Buffer> {
    const { handle } = await openChecked(root, path);
    let failure: unknown;
    try {
      let position = 0;
      for (;;) {
        throwIfCancelled(signal);
        const length = Math.min(CHUNK_BYTES, maxBytes - position);
        if (length <= 0) return;
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await deadline(
          handle.read(buffer, 0, length, position)
        );
        if (bytesRead === 0) return;
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await closeAfter(handle, failure);
    }
  }

  return {
    async stat(root, path) {
      const { real } = await check(root, path);
      return toStat(await deadline(stat(real)));
    },

    async realPath(root, path) {
      return (await check(root, path)).real;
    },

    async readDir(root, path) {
      const { real, realRel } = await check(root, path);
      const names = await deadline(readdir(real));
      return names
        .filter((name) => {
          const childRel = realRel === '' ? name : `${realRel}/${name}`;
          return !isNeverOpen(root, childRel);
        })
        .sort();
    },

    async readFile(root, path, { maxBytes, offset = 0 }) {
      const { handle, size } = await openChecked(root, path);
      let failure: unknown;
      try {
        const length = Math.max(0, Math.min(maxBytes, size - offset));
        const buffer = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await deadline(
            handle.read(buffer, filled, length - filled, offset + filled)
          );
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return buffer.subarray(0, filled);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await closeAfter(handle, failure);
      }
    },

    readStream(root, path, { signal }) {
      return chunks(root, path, signal);
    },

    async *readLines(root, path, { maxLineBytes, maxBytes, signal }) {
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      let overLong = false;
      const finishLine = (): string | undefined => {
        if (overLong) return undefined;
        let line = Buffer.concat(pending, pendingBytes);
        if (line.length > 0 && line[line.length - 1] === 0x0d) {
          line = line.subarray(0, line.length - 1);
        }
        return line.toString('utf8');
      };
      for await (const chunk of chunks(root, path, signal, maxBytes)) {
        let start = 0;
        for (;;) {
          const newline = chunk.indexOf(0x0a, start);
          const end = newline < 0 ? chunk.length : newline;
          if (!overLong) {
            const piece = chunk.subarray(start, end);
            if (pendingBytes + piece.length > maxLineBytes) {
              overLong = true;
              pending = [];
              pendingBytes = 0;
            } else if (piece.length > 0) {
              // Copy: the chunk buffer is not reused, but a slice would keep it alive.
              pending.push(Buffer.from(piece));
              pendingBytes += piece.length;
            }
          }
          if (newline < 0) break;
          yield finishLine();
          pending = [];
          pendingBytes = 0;
          overLong = false;
          start = newline + 1;
        }
      }
      if (overLong || pendingBytes > 0) yield finishLine();
    },
  };
}
