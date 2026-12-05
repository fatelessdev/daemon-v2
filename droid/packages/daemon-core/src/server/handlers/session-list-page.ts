import type {
  SessionIndexEntry,
  SessionListCursor,
  SessionListPage,
} from './types';

type ListedSession = Pick<SessionIndexEntry, 'mtime' | 'sessionId'>;

/**
 * A session's index `mtime` in epoch seconds, to the whole millisecond: its
 * listed `updatedAt`, and the unit of `endBefore` and `nextCursor`. Rounded
 * to the second, a reader resuming from any of them could skip part of a
 * second; kept below the millisecond (a file's `mtimeMs` is), a reader
 * holding it as a `Date` could resume above it and list it again.
 */
export function sessionInstant(session: ListedSession): number {
  return Math.floor(session.mtime) / 1000;
}

/**
 * The one order every session listing sorts, pages and resumes in: newest
 * instant first, then `sessionId` descending. Sessions often share an
 * instant, so the id is what lets a page end inside one.
 */
export function compareSessionListOrder(
  a: ListedSession,
  b: ListedSession
): number {
  const byInstant = sessionInstant(b) - sessionInstant(a);
  if (byInstant !== 0 || a.sessionId === b.sessionId) {
    return byInstant;
  }
  return a.sessionId < b.sessionId ? 1 : -1;
}

function isAfterCursor(
  session: ListedSession,
  { endBefore, afterSessionId }: SessionListCursor
): boolean {
  const instant = sessionInstant(session);
  return (
    endBefore === undefined ||
    instant < endBefore ||
    (instant === endBefore &&
      afterSessionId !== undefined &&
      session.sessionId < afterSessionId)
  );
}

/**
 * Cuts the page after `cursor` from `rows` in list order, matching only rows
 * past the cursor. A strict page holds the first `limit` matches; any other
 * reader resumes below the page's last instant, so its page also keeps every
 * later match at that instant. The first match past the page proves `hasMore`.
 * `limit` is a whole number of at least 1.
 */
export async function pageSessionList<
  Row extends ListedSession,
  Listed extends ListedSession,
>({
  rows,
  cursor,
  limit,
  strict,
  match,
}: {
  rows: readonly Row[];
  cursor: SessionListCursor;
  limit: number;
  strict: boolean;
  match: (row: Row) => Listed | undefined | Promise<Listed | undefined>;
}): Promise<SessionListPage<Listed>> {
  const page: Listed[] = [];
  for (const row of rows) {
    if (!isAfterCursor(row, cursor)) {
      continue;
    }
    const listed = await match(row);
    if (listed === undefined) {
      continue;
    }
    const last = page[limit - 1];
    if (
      last !== undefined &&
      (strict || sessionInstant(listed) < sessionInstant(last))
    ) {
      return {
        page,
        hasMore: true,
        nextCursor: sessionInstant(last),
        nextCursorSessionId: strict ? last.sessionId : undefined,
      };
    }
    page.push(listed);
  }
  return { page, hasMore: false };
}
