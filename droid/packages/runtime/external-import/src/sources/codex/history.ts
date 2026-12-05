import {
  ExternalImportLossCode,
  ExternalImportReasonCode,
} from '@factory/droid-sdk-core/protocol/daemon';

import { SourceReadRefusal } from '../../errors';
import { CODEX_MAX_HISTORY_CHAIN } from './constants';
import { CodexFirstLineKind, CodexSessionFolder } from './enums';
import { CodexReadFailure } from './errors';
import { readRolloutFile } from './files';

import type { ImporterHost, LossCounts } from '../../types';
import type {
  CodexFileRead,
  CodexHistoryBaseRef,
  CodexListedFile,
  CodexReadScope,
  CodexRebuiltHistory,
  CodexRecord,
  CodexRootListing,
} from './types';

export function mergeLoss(into: LossCounts, from: LossCounts): void {
  for (const code of Object.values(ExternalImportLossCode)) {
    const value = from[code];
    if (value) into[code] = (into[code] ?? 0) + value;
  }
}

function compareIds(
  left: string | undefined,
  right: string | undefined
): number {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  return left < right ? -1 : 1;
}

/** Newest modification time first, then the later rollout id: the list's guess at the current file. */
export function byNewestFile(
  left: CodexListedFile,
  right: CodexListedFile
): number {
  if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
  return compareIds(right.rolloutId, left.rolloutId);
}

/**
 * A refusal that leaves one file out of a read. Cancellation and the size
 * limit stop the whole read instead: a read over the limit is retried alone.
 */
function isUnreadable(error: unknown): boolean {
  return (
    (error instanceof SourceReadRefusal || error instanceof CodexReadFailure) &&
    error.reason !== ExternalImportReasonCode.Cancelled &&
    error.reason !== ExternalImportReasonCode.TooLarge
  );
}

/**
 * The current file of a thread: the one whose last complete line is newest;
 * old files of a reverted thread are not appended to. Ties go to the later
 * rollout id, which is time-ordered. A file that cannot be read is passed
 * over unless it is the newest by modification time, the file the list
 * describes; an older file cannot hold lines appended after it.
 */
export async function readCurrentFile(
  host: ImporterHost,
  files: readonly CodexListedFile[],
  ctx: CodexReadScope
): Promise<CodexFileRead> {
  let best: CodexFileRead | undefined;
  for (const file of [...files].sort(byNewestFile)) {
    let read: CodexFileRead;
    try {
      read = await readRolloutFile(host, file, ctx);
    } catch (error) {
      if (best && isUnreadable(error)) continue;
      throw error;
    }
    if (
      !best ||
      (read.lastAtMs ?? 0) > (best.lastAtMs ?? 0) ||
      ((read.lastAtMs ?? 0) === (best.lastAtMs ?? 0) &&
        compareIds(read.file.rolloutId, best.file.rolloutId) > 0)
    ) {
      best = read;
    }
  }
  if (!best) throw new SourceReadRefusal(ExternalImportReasonCode.NotFound);
  return best;
}

function withoutMeta(records: readonly CodexRecord[]): CodexRecord[] {
  return records.filter((record) => record.type !== 'session_meta');
}

/**
 * The thread's history: the prefix its `history_base` names (followed
 * recursively, with a loop and a depth guard), then its own records. Every
 * `session_meta` line is left out; identity comes from the current file.
 * The current file and its bases share one session size limit.
 */
export async function rebuildHistory(
  host: ImporterHost,
  current: CodexFileRead,
  listing: CodexRootListing,
  ctx: CodexReadScope
): Promise<CodexRebuiltHistory> {
  const files: CodexListedFile[] = [current.file];
  const loss: LossCounts = { ...current.loss };
  const visited = new Set<string>([
    current.file.rolloutId ?? current.file.path,
  ]);
  let baseMissing = false;
  let leftBytes = ctx.limits.maxSessionBytes - current.endOffset;

  const basePrefix = async (
    ref: CodexHistoryBaseRef,
    depth: number
  ): Promise<CodexRecord[]> => {
    if (depth >= CODEX_MAX_HISTORY_CHAIN || visited.has(ref.rolloutId)) {
      baseMissing = true;
      return [];
    }
    visited.add(ref.rolloutId);
    const file = [...(listing.byRolloutId.get(ref.rolloutId) ?? [])].sort(
      (left, right) =>
        Number(left.folder === CodexSessionFolder.Archived) -
          Number(right.folder === CodexSessionFolder.Archived) ||
        byNewestFile(left, right)
    )[0];
    if (!file) {
      baseMissing = true;
      return [];
    }
    let read: CodexFileRead;
    try {
      read = await readRolloutFile(host, file, ctx, {
        maxTotalBytes: Math.max(0, leftBytes),
      });
    } catch (error) {
      if (isUnreadable(error)) {
        baseMissing = true;
        return [];
      }
      throw error;
    }
    leftBytes -= read.endOffset;
    if (read.firstLine !== CodexFirstLineKind.SessionMeta) {
      baseMissing = true;
      return [];
    }
    files.push(file);
    mergeLoss(loss, read.loss);
    const inner = read.meta?.historyBase
      ? await basePrefix(read.meta.historyBase, depth + 1)
      : [];
    const end = ref.endOrdinalExclusive;
    if (
      end !== undefined &&
      read.records.some((r) => r.ordinal !== undefined)
    ) {
      const own = read.records.filter(
        (record) => record.ordinal === undefined || record.ordinal < end
      );
      const lastOrdinal = own.reduce(
        (highest, record) => Math.max(highest, record.ordinal ?? -1),
        0
      );
      // A base that stops short of the cut lost records after it was named.
      if (end > 1 && lastOrdinal !== end - 1) baseMissing = true;
      return withoutMeta([...inner, ...own]);
    }
    const endByteOffset = ref.endByteOffset;
    if (endByteOffset !== undefined) {
      if (read.endOffset < endByteOffset) baseMissing = true;
      return withoutMeta([
        ...inner,
        ...read.records.filter((record) => record.endOffset <= endByteOffset),
      ]);
    }
    return withoutMeta([...inner, ...read.records]);
  };

  const prefix = current.meta?.historyBase
    ? await basePrefix(current.meta.historyBase, 1)
    : [];
  return {
    records: [...prefix, ...withoutMeta(current.records)],
    files,
    baseMissing,
    loss,
  };
}
