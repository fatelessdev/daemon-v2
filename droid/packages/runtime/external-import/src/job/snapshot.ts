import { z } from 'zod';

import {
  EXTERNAL_IMPORT_DEFAULT_PAGE_SIZE,
  EXTERNAL_IMPORT_MAX_PAGE_SIZE,
  ExternalImportItemState,
  ExternalImportJobState,
} from '@factory/droid-sdk-core/protocol/daemon';
import { tryParseJson } from '@factory/utils/json';

import { isFinalJobState } from '../state/jobs';
import { isKnownItem } from '../state/schema';

import type { JobFile } from '../state/types';
import type { JobSnapshot } from '../types';
import type { ExternalImportRunner } from '@factory/droid-sdk-core/protocol/daemon';

/** A run as clients see it, from its job file. */
export function jobSnapshot(
  job: JobFile,
  runner: ExternalImportRunner,
  current?: JobSnapshot['current']
): JobSnapshot {
  const snapshot: JobSnapshot = {
    importId: job.importId,
    state: job.state,
    runner,
    needsAttention:
      job.state === ExternalImportJobState.Failed ||
      job.state === ExternalImportJobState.Interrupted ||
      job.items.some(
        (item) =>
          isKnownItem(item) && item.state === ExternalImportItemState.Failed
      ),
    createdAtMs: job.createdAtMs,
    updatedAtMs: job.updatedAtMs,
    sources: job.sources,
  };
  if (job.failureReason !== undefined) {
    snapshot.failureReason = job.failureReason;
  }
  if (job.endedAtMs !== undefined) snapshot.endedAtMs = job.endedAtMs;
  if (job.retryOf !== undefined) snapshot.retryOf = job.retryOf;
  if (job.continueOf !== undefined) snapshot.continueOf = job.continueOf;
  if (current !== undefined && !isFinalJobState(job.state)) {
    snapshot.current = current;
  }
  if (
    job.state === ExternalImportJobState.Completed &&
    job.remaining !== undefined &&
    job.remaining > 0
  ) {
    snapshot.next = { remaining: job.remaining };
  }
  return snapshot;
}

function pageSizeOf(limit: number | undefined): number {
  return Math.min(
    Math.max(Math.floor(limit ?? EXTERNAL_IMPORT_DEFAULT_PAGE_SIZE), 1),
    EXTERNAL_IMPORT_MAX_PAGE_SIZE
  );
}

/**
 * One page of a list by an offset cursor. A cursor this code did not hand
 * out starts at the beginning.
 */
export function pageOf<T>(
  list: readonly T[],
  cursor: string | undefined,
  limit: number | undefined
): { page: T[]; nextCursor?: string } {
  const offset = cursor === undefined ? 0 : Number(cursor);
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const page = list.slice(start, start + pageSizeOf(limit));
  const next = start + page.length;
  return next < list.length ? { page, nextCursor: String(next) } : { page };
}

interface SessionPosition {
  lastActivityMs: number;
  key: string;
}

const SessionCursorSchema = z.tuple([z.number(), z.string()]);

function sessionPositionOf(cursor: string): SessionPosition | undefined {
  const parsed = SessionCursorSchema.safeParse(tryParseJson(cursor));
  return parsed.success
    ? { lastActivityMs: parsed.data[0], key: parsed.data[1] }
    : undefined;
}

/**
 * One page of sessions sorted newest first, then by key, by a cursor naming
 * the sort position of the last row handed out: a row that lands before that
 * position while the list is still filling in does not shift the next page
 * back onto rows already shown. A cursor this code did not hand out starts
 * at the beginning.
 */
export function sessionPageOf<T extends SessionPosition>(
  list: readonly T[],
  cursor: string | undefined,
  limit: number | undefined
): { page: T[]; nextCursor?: string } {
  const after = cursor === undefined ? undefined : sessionPositionOf(cursor);
  const found =
    after === undefined
      ? 0
      : list.findIndex(
          (row) =>
            row.lastActivityMs < after.lastActivityMs ||
            (row.lastActivityMs === after.lastActivityMs &&
              row.key.localeCompare(after.key) > 0)
        );
  const start = found === -1 ? list.length : found;
  const page = list.slice(start, start + pageSizeOf(limit));
  const last = page.at(-1);
  return last !== undefined && start + page.length < list.length
    ? { page, nextCursor: JSON.stringify([last.lastActivityMs, last.key]) }
    : { page };
}
