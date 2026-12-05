import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { MAX_SESSIONS_PAGE_SIZE } from '@factory/common/api/sessions';
import {
  FactoryDroidSessionListItemSchema,
  SessionPaginationSchema,
} from '@factory/common/sessionV2';
import {
  FactoryDroidMessageSchema,
  type FactoryDroidMessage,
  type MessageRoleNoSystem,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import {
  AuthenticationError,
  HttpStatusCode,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';

import { BackendClient } from '@/api/BackendClient';
import {
  parseEachDroppingUnreadable,
  SessionRowArtifactsSchema,
  SessionRowAttentionSchema,
} from '@/api/schemas';
import type { BackendSessionPage, BackendSessionRow } from '@/api/types';
import { isAirgapEnabled } from '@/environment';

/** A session link such as `https://app.factory.ai/sessions/<id>` names its id. */
export function toSessionId(reference: string): string {
  if (!URL.canParse(reference)) return reference;
  const [, id] =
    /^\/sessions\/([^/]+)\/?$/.exec(new URL(reference).pathname) ?? [];
  return id ?? reference;
}

/**
 * Top-level sessions read per page of the backend list. The backend scans
 * the same documents whatever the limit, so a larger page saves round trips.
 */
const BACKEND_SESSION_PAGE_SIZE = 25;

/**
 * The fields of a backend session row other clients' droids are listed
 * from. Rows are read one by one, without the list schema's strictness, so
 * a field the backend adds later or one malformed row drops only that row.
 */
export const BackendSessionRowSchema = FactoryDroidSessionListItemSchema.pick({
  id: true,
  messagesCount: true,
  hostId: true,
  computerId: true,
  title: true,
  createdAt: true,
  updatedAt: true,
  // Kept strict: an unknown status drops the row and fails a read, since no
  // fallback is safe (read as idle, it can wake and load a paused computer).
  droidStatus: true,
  tags: true,
  archivedAt: true,
  parent: true,
  callingSessionId: true,
  originalWorkingDirectory: true,
})
  .extend({
    // A connection type a newer backend adds must not drop the row:
    // `computerId` or `hostId` still places the session.
    machineConnectionType:
      FactoryDroidSessionListItemSchema.shape.machineConnectionType
        .optional()
        .catch(undefined),
    artifacts: SessionRowArtifactsSchema,
    // Usage is display-only, so a malformed figure must not drop the row.
    factoryCredits:
      FactoryDroidSessionListItemSchema.shape.factoryCredits.catch(undefined),
    attention: SessionRowAttentionSchema,
  })
  .strip();

/**
 * Set once a server answers `includeAttention` with 400: a Prem that predates
 * the param rejects unknown query params rather than ignoring them.
 */
let listAttentionUnsupported = false;
/** Unreadable pagination ends the list at this page instead of dropping it. */
const BackendSessionListSchema = z.object({
  sessions: z.array(z.unknown()),
  pagination: SessionPaginationSchema.strip().optional().catch(undefined),
});

/**
 * One page of the caller's top-level sessions on every machine, newest first, as
 * Cloud Sync recorded them. `cursor` is the previous page's `nextCursor`.
 * Archived sessions are left out by the backend; the list is empty without
 * Cloud Sync. Rejects on an unreadable list; unreadable rows are dropped.
 * `missionV2` lists Missions 2.0 sessions instead of the sessions outside
 * missions; `archived` lists only archived sessions instead. `query`
 * keeps the sessions whose title or id contains it, ignoring case.
 * `requireCredentials` fails it unsent when signed out, as
 * {@link readBackendSession} does.
 */
export async function listBackendSessionPage({
  signal,
  cursor,
  missionV2 = false,
  archived = false,
  query,
  limit = BACKEND_SESSION_PAGE_SIZE,
  requireCredentials,
}: {
  signal?: AbortSignal;
  cursor?: string | null;
  missionV2?: boolean;
  archived?: boolean;
  query?: string;
  limit?: number;
  requireCredentials?: boolean;
} = {}): Promise<BackendSessionPage> {
  const params = new URLSearchParams({
    lite: 'true',
    ...(missionV2
      ? { missionSessions: 'true', missionVersion: 'v2' }
      : { missionSessions: 'false' }),
    // Subagents would take page slots; a connected daemon lists its opened ones.
    includeChildSessions: 'false',
    limit: String(limit),
  });
  if (cursor) params.set('cursor', cursor);
  if (query) params.set('query', query);
  const requestPage = (withAttention: boolean) => {
    const pageQuery = new URLSearchParams(params);
    if (withAttention) pageQuery.set('includeAttention', 'true');
    return new BackendClient().request({
      route: archived
        ? BackendRoute.ListArchivedSessions
        : BackendRoute.ListSessions,
      init: { signal },
      query: pageQuery,
      requireCredentials,
    });
  };
  let response: Response;
  if (listAttentionUnsupported) {
    response = await requestPage(false);
  } else {
    try {
      response = await requestPage(true);
    } catch (error) {
      if (!isFetchErrorWithStatus(error, [HttpStatusCode.BadRequest])) {
        throw error;
      }
      response = await requestPage(false);
      listAttentionUnsupported = true;
    }
  }
  const list = BackendSessionListSchema.safeParse(await response.json());
  if (!list.success) {
    throw new MetaError('Unexpected backend session list', {
      cause: list.error,
    });
  }
  const rows: BackendSessionRow[] = parseEachDroppingUnreadable(
    list.data.sessions,
    BackendSessionRowSchema,
    '[DroidsView] Dropped unreadable backend session rows'
  );
  const pagination = list.data.pagination;
  return {
    rows,
    nextCursor: pagination?.hasMore ? pagination.nextBefore : null,
  };
}

/**
 * One of the caller's sessions as Cloud Sync recorded it, read like a row
 * of the list and asked for without its messages; null when the backend has
 * no such session for the caller. A Prem from before `lite` ignores it and
 * still returns every message. `requireCredentials` fails it unsent with an
 * authentication error when signed out, instead of asking without credentials.
 */
export async function readBackendSession(
  sessionId: string,
  options: { requireCredentials?: boolean; signal?: AbortSignal } = {}
): Promise<BackendSessionRow | null> {
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.GetSession,
      params: { sessionId },
      init: { signal: options.signal },
      query: new URLSearchParams({ lite: 'true' }),
      requireCredentials: options.requireCredentials,
    });
    return BackendSessionRowSchema.parse(await response.json());
  } catch (error) {
    if (isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) return null;
    throw error;
  }
}

/**
 * What `read` reads of the caller's sessions, or null when this client may
 * read nothing: the backend refuses it, this client is signed out, or
 * Airgap Mode is on. Signed out or in Airgap Mode, nothing is sent. Rejects
 * on any other failure, since the sessions may well exist.
 */
async function readAsCaller<T>(
  read: (options: { requireCredentials: true }) => Promise<T>
): Promise<T | null> {
  if (isAirgapEnabled()) return null;
  try {
    return await read({ requireCredentials: true });
  } catch (error) {
    if (
      !(error instanceof AuthenticationError) &&
      !isFetchErrorWithStatus(error, [
        HttpStatusCode.Unauthorized,
        HttpStatusCode.Forbidden,
      ])
    ) {
      throw error;
    }
    logWarn('[Sessions] Could not read sessions as the caller', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return null;
  }
}

/**
 * The backend's record of a session, or null when the backend has none or
 * this client may not read it; see {@link readAsCaller}.
 */
export function findBackendSession(
  sessionId: string
): Promise<BackendSessionRow | null> {
  return readAsCaller((options) => readBackendSession(sessionId, options));
}

/**
 * The caller's newest top-level sessions on every machine, one page of the
 * largest size the backend serves; none when this client may not read them,
 * see {@link readAsCaller}.
 */
export async function findBackendSessions(
  signal: AbortSignal
): Promise<readonly BackendSessionRow[]> {
  const page = await readAsCaller((options) =>
    listBackendSessionPage({
      ...options,
      signal,
      limit: MAX_SESSIONS_PAGE_SIZE,
    })
  );
  return page?.rows ?? [];
}

/**
 * Archives one of the caller's sessions on the backend alone, leaving any
 * daemon copy untouched. Rejects when the backend refuses.
 */
export async function archiveBackendSession(sessionId: string): Promise<void> {
  await new BackendClient().request({
    route: BackendRoute.ArchiveSession,
    params: { sessionId },
  });
}

export async function unarchiveBackendSession(
  sessionId: string
): Promise<void> {
  await new BackendClient().request({
    route: BackendRoute.UnarchiveSession,
    params: { sessionId },
  });
}

/**
 * Whether the backend has the session, which it does once the session's own
 * machine syncs it to the cloud. Rejects when the lookup itself fails.
 */
export async function isSessionInBackend(sessionId: string): Promise<boolean> {
  return (await readBackendSession(sessionId)) !== null;
}

/** Unreadable messages are dropped one by one, like unreadable rows. */
const BackendSessionMessagesSchema = z.object({
  messages: z.array(z.unknown()),
  pagination: z
    .object({ nextCursor: z.string().nullish() })
    .partial()
    .optional()
    .catch(undefined),
});

/**
 * A page of the messages of a session the caller can read (their own, or one
 * shared with them or their organization) as Cloud Sync recorded them, newest
 * first, read without reaching the machine it runs on, from
 * `cursor` (the latest without one) and with the cursor of the next older
 * page while there is one. Rejects when the backend refuses or the list is
 * unreadable; unreadable messages are dropped. With `computerId`, the
 * backend reads the transcript from the daemon on that computer instead,
 * whose cursors are its own.
 */
export async function readBackendSessionMessagePage({
  sessionId,
  limit,
  cursor,
  role,
  computerId,
  signal,
}: {
  sessionId: string;
  limit: number;
  cursor?: string;
  role?: MessageRoleNoSystem;
  computerId?: string;
  signal?: AbortSignal;
}): Promise<{ messages: FactoryDroidMessage[]; nextCursor: string | null }> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  if (role) query.set('role', role);
  if (computerId) query.set('computerId', computerId);
  const response = await new BackendClient().request({
    route: computerId
      ? BackendRoute.ListComputerSessionMessages
      : BackendRoute.ListSessionMessages,
    params: { sessionId },
    init: { signal },
    query,
  });
  const list = BackendSessionMessagesSchema.safeParse(await response.json());
  if (!list.success) {
    throw new MetaError('Unexpected backend session messages', {
      cause: list.error,
    });
  }
  return {
    messages: parseEachDroppingUnreadable(
      list.data.messages,
      FactoryDroidMessageSchema,
      '[DroidsView] Dropped unreadable backend session messages'
    ),
    nextCursor: list.data.pagination?.nextCursor ?? null,
  };
}

/** The latest `limit` messages of {@link readBackendSessionMessagePage}. */
export async function listBackendSessionMessages(query: {
  sessionId: string;
  limit: number;
  role?: MessageRoleNoSystem;
  signal?: AbortSignal;
}): Promise<FactoryDroidMessage[]> {
  return (await readBackendSessionMessagePage(query)).messages;
}
