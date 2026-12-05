import { byRecency, toListedSession } from '@factory/runtime/session-index';

import { findBackendSessions } from '@/api/sessions';
import type { BackendSessionRow } from '@/api/types';
import { placeRemoteSessions } from '@/services/machines/locate';
import type { RemoteResume, SessionPlacement } from '@/services/machines/types';
import { getSessionService } from '@/services/SessionService';
import type { SelectorSession, SessionMetadata } from '@/services/types';

/**
 * A session on another machine as the picker lists it, by the rules a
 * session in this machine's index lists by. Its folder is on that machine,
 * so it is never in the current project.
 */
function toSelectorSession(
  resume: RemoteResume,
  favorites: ReadonlySet<string>
): SelectorSession {
  const { row } = resume;
  return {
    ...toListedSession(
      {
        sessionId: row.id,
        title: row.title,
        messagesCount: row.messagesCount ?? 0,
        modifiedTimeMs: row.updatedAt,
        firstEventAtMs: row.createdAt,
        parent: row.parent ?? undefined,
        cwd: row.originalWorkingDirectory,
        tags: row.tags?.map(({ name }) => name) ?? [],
        // The backend's row names no mission role.
        isMissionRoleKnown: false,
      },
      favorites
    ),
    elsewhere: resume,
  };
}

/**
 * Lists the caller's newest sessions, and their pinned ones however old,
 * that {@link placeRemoteSessions} places on another machine, which this one
 * opens them on; none when this client may not read the backend's list.
 * Lists them again once the computers the computer list lacks for them are
 * looked up. `pinned`, this open's pinned sync, resolves to the pinned
 * sessions' records once it has cached their ids, which pins are read from.
 * The newest sessions are placed while it is out; pinned ones older than
 * them, once it settles.
 */
export async function listSessionsElsewhere(
  signal: AbortSignal,
  pinned: Promise<readonly BackendSessionRow[]>,
  list: (sessions: SelectorSession[]) => void
): Promise<void> {
  const newest = findBackendSessions(signal);
  const both = await Promise.all([
    newest.then(placeRemoteSessions),
    Promise.all([newest, pinned]).then(([rows, pinnedRows]) => {
      const newestIds = new Set(rows.map(({ id }) => id));
      return placeRemoteSessions(
        pinnedRows.filter(({ id }) => !newestIds.has(id))
      );
    }),
  ]);
  const placed = both.flatMap((placement) => placement.placed);
  const lookedUp = both.some((placement) => placement.lookedUp)
    ? Promise.all(
        both.map((placement) => placement.lookedUp ?? placement.placed)
      ).then((each) => each.flat())
    : undefined;
  const toSessions = async (placements: readonly SessionPlacement[]) => {
    const resumes = placements.filter(
      (placement): placement is RemoteResume =>
        placement.kind === 'remote' &&
        // Only a known zero is empty, as in the Droids view: a list may omit
        // the count.
        placement.row.messagesCount !== 0
    );
    if (resumes.length === 0) return [];
    const favorites = getSessionService().loadFavoriteSessions();
    return resumes.map((resume) => toSelectorSession(resume, favorites));
  };
  const sessions = await toSessions(placed);
  // An empty answer ends the picker's search, so it is given once, when no
  // lookup is left that could list a session.
  if (sessions.length > 0 || !lookedUp) list(sessions);
  if (lookedUp) list(await toSessions(await lookedUp));
}

/**
 * One list, newest first. A session this machine's index also has lists
 * as its row here, as resuming it by id would open it here.
 */
export function mergeSelectorSessions(
  local: SessionMetadata[],
  elsewhere: readonly SelectorSession[]
): SelectorSession[] {
  if (elsewhere.length === 0) return local;
  const localIds = new Set(local.map(({ id }) => id));
  return [...local, ...elsewhere.filter(({ id }) => !localIds.has(id))].sort(
    byRecency
  );
}
