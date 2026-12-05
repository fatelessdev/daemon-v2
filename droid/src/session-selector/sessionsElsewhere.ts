import { byRecency, toListedSession } from '@factory/runtime/session-index';

import { findBackendSessions } from '@/api/sessions';
import { locateRemoteSessions } from '@/services/machines/locate';
import type { RemoteResume } from '@/services/machines/types';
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
 * The caller's newest sessions that {@link locateRemoteSessions} places on
 * another machine, which this one opens them on; none when this client may
 * not read the backend's list. Pins are read once `pinned`, this open's
 * pinned sync, settles.
 */
export async function listSessionsElsewhere(
  signal: AbortSignal,
  pinned: Promise<unknown>
): Promise<SelectorSession[]> {
  const placed = await locateRemoteSessions(await findBackendSessions(signal));
  const resumes = placed.filter(
    (placement): placement is RemoteResume =>
      placement.kind === 'remote' &&
      // Only a known zero is empty, as in the Droids view: a list may omit
      // the count.
      placement.row.messagesCount !== 0
  );
  if (resumes.length === 0) return [];
  await pinned;
  const favorites = getSessionService().loadFavoriteSessions();
  return resumes.map((resume) => toSelectorSession(resume, favorites));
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
