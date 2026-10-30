import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { MissionAgentAttentionKind } from '@factory/common/session';
import {
  FactoryDroidSessionListItemSchema,
  SessionPaginationSchema,
} from '@factory/common/sessionV2';
import { SessionArtifactSchema } from '@factory/droid-sdk-core/protocol/session';
import {
  FactoryDroidMessageSchema,
  type FactoryDroidMessage,
  type MessageRoleNoSystem,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';

import { BackendClient } from '@/api/BackendClient';
import type { BackendSessionPage, BackendSessionRow } from '@/api/types';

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
    // Read one by one without the write-side strictness, so an artifact a
    // newer backend writes drops only itself, not the droid's pull request.
    artifacts: z
      .array(z.unknown())
      .optional()
      .catch(undefined)
      .transform((artifacts) =>
        artifacts?.flatMap((artifact) => {
          const parsed = SessionArtifactSchema.strip().safeParse(artifact);
          return parsed.success ? [parsed.data] : [];
        })
      ),
    // What the session waits on. A kind a newer client publishes reads as
    // undefined: the session still waits on the user, for something unnamed.
    // Missing on a Prem that predates it, which says nothing either way.
    attention: z
      .object({
        kind: z
          .nativeEnum(MissionAgentAttentionKind)
          .optional()
          .catch(undefined),
      })
      .strip()
      .nullable()
      .optional()
      .catch(undefined),
  })
  .strip();

/** Parses each item on its own, dropping and counting the unreadable ones. */
function parseEachDroppingUnreadable<TSchema extends z.ZodTypeAny>(
  items: readonly unknown[],
  schema: TSchema,
  droppedMessage: string
): z.output<TSchema>[] {
  const parsed: z.output<TSchema>[] = [];
  let dropped = 0;
  for (const item of items) {
    const result = schema.safeParse(item);
    if (result.success) parsed.push(result.data);
    else dropped += 1;
  }
  if (dropped > 0) {
    logWarn(droppedMessage, { count: dropped });
  }
  return parsed;
}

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
 */
export async function listBackendSessionPage({
  signal,
  cursor,
  missionV2 = false,
  archived = false,
  query,
}: {
  signal?: AbortSignal;
  cursor?: string | null;
  missionV2?: boolean;
  archived?: boolean;
  query?: string;
} = {}): Promise<BackendSessionPage> {
  const params = new URLSearchParams({
    lite: 'true',
    ...(missionV2
      ? { missionSessions: 'true', missionVersion: 'v2' }
      : { missionSessions: 'false' }),
    // Subagents would take page slots; a connected daemon lists its opened ones.
    includeChildSessions: 'false',
    limit: String(BACKEND_SESSION_PAGE_SIZE),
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
 * of the list; null when the backend has no such session for the caller.
 */
export async function readBackendSession(
  sessionId: string
): Promise<BackendSessionRow | null> {
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.GetSession,
      params: { sessionId },
    });
    return BackendSessionRowSchema.parse(await response.json());
  } catch (error) {
    if (isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) return null;
    throw error;
  }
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
});

/**
 * The latest `limit` messages of one of the caller's sessions as Cloud Sync
 * recorded them, newest first, read without reaching the machine it runs
 * on. Rejects when the backend refuses or the list is unreadable;
 * unreadable messages are dropped.
 */
export async function listBackendSessionMessages({
  sessionId,
  limit,
  role,
  signal,
}: {
  sessionId: string;
  limit: number;
  role?: MessageRoleNoSystem;
  signal?: AbortSignal;
}): Promise<FactoryDroidMessage[]> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (role) query.set('role', role);
  const response = await new BackendClient().request({
    route: BackendRoute.ListSessionMessages,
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
  return parseEachDroppingUnreadable(
    list.data.messages,
    FactoryDroidMessageSchema,
    '[DroidsView] Dropped unreadable backend session messages'
  );
}
