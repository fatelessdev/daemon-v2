import fs from 'fs';
import path from 'path';

import { z } from 'zod';

import {
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_EXEC,
  SESSION_TAG_SUBAGENT,
} from '@factory/common/session';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode, getErrorKind } from '@factory/utils/errors';
import { hasMissionV2SessionTag } from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import {
  isSessionIndexDiskFull,
  openSessionIndexForRead,
  openSessionIndexSnapshot,
  readySessionIndexStore,
} from './access';
import { SessionIndexStatus } from './enums';

import type {
  IndexedListingRequest,
  IndexedSession,
  IndexedSessionEntry,
  ListedSession,
  SessionIndexStore,
  SessionListingOptions,
} from './types';

/** Tolerates invalid individual entries, but rejects a malformed favorites file. */
const FavoriteIdsSchema = z.array(z.unknown()).transform((values) =>
  values.flatMap((value) => {
    const parsed = z.string().safeParse(value);
    return parsed.success ? [parsed.data] : [];
  })
);

/** Reads the shared local favorites file, degrading to no favorites on failure. */
export function readFavoriteSessionIds(sessionsDir: string): Set<string> {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(sessionsDir, '.favorites'), 'utf-8');
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarnOnce(
        'session-listing-favorites-unreadable',
        'Could not read the session favorites file',
        { source: 'session-index', state: 'favorites-unreadable' }
      );
    }
    return new Set();
  }
  try {
    return new Set(FavoriteIdsSchema.parse(JSON.parse(raw)));
  } catch (error) {
    // Parser errors can contain file bytes; only the classification is safe.
    logWarnOnce(
      'session-listing-favorites-malformed',
      'Invalid session favorites file format',
      {
        source: 'session-index',
        state: 'favorites-invalid-format',
        reason: getErrorKind(error),
      }
    );
    return new Set();
  }
}

/** The order sessions list in: the latest modified first. */
export function byRecency(
  a: Pick<ListedSession, 'modifiedTime'>,
  b: Pick<ListedSession, 'modifiedTime'>
): number {
  return b.modifiedTime.getTime() - a.modifiedTime.getTime();
}

/** Applies shared project/archive visibility and global recency ordering. */
export function selectListedSessions({
  sessions,
  isGlobal,
  options = {},
}: {
  sessions: readonly ListedSession[];
  isGlobal: (session: ListedSession) => boolean;
  options?: SessionListingOptions;
}): ListedSession[] {
  return sessions
    .filter(
      (session) =>
        !session.isBtwFork &&
        (options.includeArchived || !session.archivedAt) &&
        ((!!options.currentCwd && session.cwd === options.currentCwd) ||
          isGlobal(session) ||
          options.fetchOutsideCWD)
    )
    .sort(
      (a, b) =>
        byRecency(a, b) ||
        (options.currentCwd
          ? Number(b.cwd === options.currentCwd) -
            Number(a.cwd === options.currentCwd)
          : 0)
    );
}

/** Includes artifact-backed sessions and resolved orchestrators, never BTW forks. */
export function selectMissionSessions(
  sessions: readonly ListedSession[],
  artifactSessionIds: readonly string[]
): ListedSession[] {
  const artifacts = new Set(artifactSessionIds);
  return sessions
    .filter(
      (session) =>
        !session.isBtwFork &&
        (artifacts.has(session.id) ||
          session.decompSessionType === DecompSessionType.Orchestrator)
    )
    .sort(byRecency);
}

/**
 * Projects a session into a listed session; creation time uses the first
 * event. Reads only these fields, so a session from another source, such as
 * the backend's list, projects by the same rules.
 */
export function toListedSession(
  session: Pick<
    IndexedSession,
    | 'archivedAt'
    | 'callingSessionId'
    | 'cwd'
    | 'firstEventAtMs'
    | 'hasUserVisibleMessages'
    | 'isMissionRoleKnown'
    | 'lastEventAtMs'
    | 'messagesCount'
    | 'mission'
    | 'missionRole'
    | 'modifiedTimeMs'
    | 'orgId'
    | 'owner'
    | 'parent'
    | 'sessionId'
    | 'tags'
    | 'title'
  >,
  favorites: ReadonlySet<string>,
  currentCwd?: string
): ListedSession {
  const modifiedTimeMs = session.modifiedTimeMs ?? session.lastEventAtMs ?? 0;
  return {
    id: session.sessionId,
    title: session.title ?? '',
    owner: session.owner ?? '',
    organizationId: session.orgId,
    messageCount: session.messagesCount,
    hasUserVisibleMessages: session.hasUserVisibleMessages,
    modifiedTime: new Date(modifiedTimeMs),
    createdTime: new Date(session.firstEventAtMs ?? modifiedTimeMs),
    isFavorite: favorites.has(session.sessionId),
    ...(session.parent ? { parentId: session.parent } : {}),
    ...(session.callingSessionId
      ? { callingSessionId: session.callingSessionId }
      : {}),
    ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
    cwd: session.cwd,
    isCurrentProject: currentCwd !== undefined && session.cwd === currentCwd,
    ...(session.tags.includes(SESSION_TAG_EXEC) ? { isExec: true } : {}),
    ...(session.tags.includes(SESSION_TAG_BTW_FORK) ? { isBtwFork: true } : {}),
    ...(session.tags.includes(SESSION_TAG_SUBAGENT)
      ? { isSubagent: true }
      : {}),
    ...(hasMissionV2SessionTag(session.tags.map((name) => ({ name })))
      ? { isMissionV2: true }
      : {}),
    tags: session.tags,
    decompSessionType: session.missionRole,
    decompMissionId: session.mission,
    isMissionRoleKnown: session.isMissionRoleKnown === true,
  };
}

enum ListingSource {
  Index = 'index',
  Unavailable = 'unavailable',
  /**
   * Served from a file no covering refresh has reached yet, which fills as its
   * rebuild runs; see `readIndexedSessions`.
   */
  NotRefreshed = 'not-refreshed',
  /** Read from the main file alone while the disk is full; see `readSnapshot`. */
  Snapshot = 'snapshot',
}

const reportedSources = new Set<ListingSource>();

/**
 * Once per process per outcome, with the reason when the store was unavailable
 * (`busy`, `failed`, ...) so a fleet can tell a lock collision from a broken
 * file.
 */
function reportSource(source: ListingSource, reason?: string): void {
  if (reportedSources.has(source)) return;
  reportedSources.add(source);
  logInfo('[SessionIndex] session listing source', {
    source: 'session-index',
    state: source,
    ...(reason === undefined ? {} : { reason }),
  });
}

/**
 * An indexed listing — one query, the favorites read, and the projection and
 * ordering of every row — should take single-digit milliseconds; one that took
 * longer than this from call to final result is reported once per process with
 * how it ended, since the time is spent on the thread rendering the TUI. The
 * time includes the store's open when this listing is what started it, and
 * the busy retries of that open.
 */
const LISTING_SLOW_MS = 100;

function reportSlowListing(source: ListingSource, startedAt: number): void {
  const durationMs = performance.now() - startedAt;
  if (durationMs < LISTING_SLOW_MS) return;
  logWarnOnce(
    'session-index-listing-slow',
    '[SessionIndex] session listing was slow',
    {
      source: 'session-index',
      state: source,
      durationMs: Math.round(durationMs),
    }
  );
}

/**
 * How long the first listing from a file no refresh has covered waits for the
 * rebuild its open asked for. A picker lists once when it opens, so without
 * the wait it shows a near-empty list it never replaces, and `--last` resumes
 * from nothing. The bound trades that against holding a picker open behind a
 * rebuild that takes seconds; most new indexes are covered well inside it.
 *
 * Listings that start during the wait share it: a client that asks for several
 * pages at once would otherwise get a near-empty answer for all but the first.
 * Once per store: a rebuild that cannot cover the file — an unreadable
 * directory — must not cost every listing the wait.
 */
const LISTING_COVERAGE_WAIT_MS = 2_000;
const LISTING_COVERAGE_POLL_MS = 50;

/** Whether a listing read a store a covering refresh had reached. */
type Coverage = ListingSource.Index | ListingSource.NotRefreshed;

const coverageWaits = new WeakMap<SessionIndexStore, Promise<Coverage>>();

async function pollForCoverage(store: SessionIndexStore): Promise<Coverage> {
  const deadline = performance.now() + LISTING_COVERAGE_WAIT_MS;
  while (performance.now() < deadline) {
    await sleep(LISTING_COVERAGE_POLL_MS);
    if (store.lastFullRefreshAtMs() !== undefined) return ListingSource.Index;
  }
  return ListingSource.NotRefreshed;
}

async function awaitCoverage(store: SessionIndexStore): Promise<Coverage> {
  if (store.lastFullRefreshAtMs() !== undefined) return ListingSource.Index;
  const shared = coverageWaits.get(store);
  if (shared !== undefined) return await shared;
  const wait = pollForCoverage(store);
  // The listing that started the wait sees its failure; later ones serve what
  // is there, as they would after a wait that ran out.
  coverageWaits.set(
    store,
    wait.catch(() => ListingSource.NotRefreshed)
  );
  return await wait;
}

function listFromStore(
  request: IndexedListingRequest
): (store: SessionIndexStore) => Promise<readonly IndexedSession[]> {
  return async (store) => {
    const coverage = await awaitCoverage(store);
    const visibility = await request.resolveVisibility();
    // Only the authenticated organization is bound: the extra organizations
    // `general.sessionVisibleOrganizationIds` names are not listed from here.
    const sessions = store.listSessions({
      activeOrganizationId: visibility.activeOrganizationId,
      airgapEnabled: visibility.airgapEnabled === true,
    });
    reportSource(coverage);
    return sessions;
  };
}

async function listEntriesFromStore(
  store: SessionIndexStore
): Promise<readonly IndexedSessionEntry[]> {
  const coverage = await awaitCoverage(store);
  const entries = store.listSessionEntries();
  reportSource(coverage);
  return entries;
}

/**
 * How long a listing waits for a peer to release the writer slot before it
 * reports the index unavailable. A peer holds it for a migration or a refresh
 * batch, seconds at most; a listing has nothing else to answer from.
 */
const LISTING_OPEN_WAIT_MS = 10_000;
const LISTING_OPEN_RETRY_MAX_DELAY_MS = 1_000;

/**
 * The store a listing reads, waiting out a peer's writer slot. Any other
 * outcome is final for this listing and rejects: there is no other listing
 * to hand it to.
 */
async function openStoreForListing(
  startedAt: number
): Promise<SessionIndexStore> {
  for (let attempt = 0; ; attempt += 1) {
    const availability = await openSessionIndexForRead();
    if (availability.kind === 'ready') return availability.store;
    if (
      availability.reason !== SessionIndexStatus.Busy ||
      performance.now() - startedAt >= LISTING_OPEN_WAIT_MS
    ) {
      throw new MetaError('Session index unavailable for listing', {
        source: 'session-index',
        reason: availability.reason,
      });
    }
    await sleep(Math.min(LISTING_OPEN_RETRY_MAX_DELAY_MS, 100 * 2 ** attempt));
  }
}

/**
 * The rows of the index as the main file holds it, for a listing while the
 * disk is full, or undefined when that read fails too. The host still says the
 * disk is full: what is still in the `-wal` is missing.
 */
async function readSnapshot<Row>(
  read: (store: SessionIndexStore) => Promise<readonly Row[]>
): Promise<readonly Row[] | undefined> {
  const store = await openSessionIndexSnapshot();
  if (store === undefined) return undefined;
  // A snapshot never fills, so waiting for its coverage would only cost time.
  coverageWaits.set(store, Promise.resolve(ListingSource.NotRefreshed));
  try {
    const rows = await read(store);
    reportSource(ListingSource.Snapshot);
    return rows;
  } catch (error) {
    logWarnOnce(
      'session-index-snapshot-read-failed',
      'Could not list sessions from the session index snapshot',
      { source: 'session-index', reason: getErrorKind(error) }
    );
    return undefined;
  } finally {
    store.close();
  }
}

/**
 * The indexed rows for the caller's scope. It answers from the index or
 * rejects; an empty array is a successful empty result.
 *
 * **This function reads rows. It never walks the sessions directory.** The
 * index exists so that a listing costs one query instead of a `stat` of every
 * transcript, which takes a second on a large corpus. Freshness is the writer's job: every path
 * that changes a session — create, append, title, settings, archive — notifies
 * the index from the process that made the change, and the daemon's refresh on
 * start ingests anything written by a process that could not (an older build,
 * a tool editing transcripts). A row this reader cannot trust is a writer that
 * forgot to notify, and the fix is that writer, not a scan here. Adding
 * discovery, `store.refresh()`, or any per-file `stat` to this path turns the
 * listing into an O(transcripts) scan.
 *
 * The store is the process's one open, joined or started here and never
 * waited on behind the host's startup gate; see `openSessionIndexForRead`. A
 * peer holding the writer slot is waited out for up to
 * {@link LISTING_OPEN_WAIT_MS}.
 *
 * A file no covering refresh has reached (`lastFullRefreshAtMs` unset) is
 * served as it is: a fresh file, one a migration has marked for re-reading, or
 * the one a quarantine left behind. Its open has asked the host for the
 * rebuild that fills it, newest transcripts first, so the listing grows with
 * each call. Listings from such a store share one wait of up to
 * {@link LISTING_COVERAGE_WAIT_MS} for that rebuild to cover it.
 *
 * A read that fails is tried once more: from the fresh file when the failure
 * was corruption its owner has just quarantined, from the same store
 * otherwise. An open that found the disk full is answered from the main file
 * alone; see `readSnapshot`.
 */
async function readIndexedSessions<Row>(
  read: (store: SessionIndexStore) => Promise<readonly Row[]>,
  startedAt: number
): Promise<readonly Row[]> {
  let retried = false;
  try {
    for (;;) {
      const store = await openStoreForListing(startedAt);
      try {
        return await read(store);
      } catch (error) {
        if (retried) throw error;
        retried = true;
        logWarnOnce(
          'session-index-listing-retried',
          'Retrying a session index listing that failed',
          {
            source: 'session-index',
            state:
              readySessionIndexStore() === store
                ? 'listing-retried'
                : 'listing-retried-replaced',
            reason: getErrorKind(error),
          }
        );
      }
    }
  } catch (error) {
    if (isSessionIndexDiskFull()) {
      const rows = await readSnapshot(read);
      if (rows !== undefined) return rows;
    }
    // What a report needs rides on the rejection, not on a log beside it.
    // `reason` is the error's class, which a fleet can group by where the
    // message cannot be.
    throw new MetaError('Could not list sessions from the session index', {
      source: 'session-index',
      state: ListingSource.Unavailable,
      reason: getErrorKind(error),
      // A read that met corruption has just paid for a `quick_check` of the
      // whole file on this thread.
      durationMs: Math.round(performance.now() - startedAt),
      cause: error,
    });
  }
}

/** The indexed listing. Rejects when the index cannot be read. */
export async function listSessionsFromIndex(
  request: IndexedListingRequest,
  options: SessionListingOptions
): Promise<ListedSession[]> {
  const startedAt = performance.now();
  const sessions = await readIndexedSessions(listFromStore(request), startedAt);
  const favorites = readFavoriteSessionIds(request.sessionsDir);
  const globalIds = new Set(
    sessions
      .filter((session) => session.projectKey === '')
      .map((session) => session.sessionId)
  );
  const listed = selectListedSessions({
    sessions: sessions.map((session) =>
      toListedSession(session, favorites, options.currentCwd)
    ),
    isGlobal: (session) => globalIds.has(session.id),
    options,
  });
  reportSlowListing(ListingSource.Index, startedAt);
  return listed;
}

/** Indexed mission candidates. Rejects when the index cannot be read. */
export async function listMissionSessionsFromIndex(
  request: IndexedListingRequest,
  artifactSessionIds: readonly string[]
): Promise<ListedSession[]> {
  const startedAt = performance.now();
  const sessions = await readIndexedSessions(listFromStore(request), startedAt);
  const favorites = readFavoriteSessionIds(request.sessionsDir);
  const listed = selectMissionSessions(
    sessions.map((session) => toListedSession(session, favorites)),
    artifactSessionIds
  );
  reportSlowListing(ListingSource.Index, startedAt);
  return listed;
}

/**
 * Every indexed session with the daemon's fields. Unscoped: the daemon applies
 * each caller's tenancy to the result itself. Rejects when the index cannot be
 * read.
 */
export async function listSessionEntriesFromIndex(): Promise<
  readonly IndexedSessionEntry[]
> {
  const startedAt = performance.now();
  const entries = await readIndexedSessions(listEntriesFromStore, startedAt);
  reportSlowListing(ListingSource.Index, startedAt);
  return entries;
}
