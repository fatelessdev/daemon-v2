import { CloudSessionSearchCoverageReason } from '@factory/common/api/prem';
import { DEFAULT_SESSION_SEARCH_CONTEXT_CHARS } from '@factory/common/session';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  boundSessionSearchRequest,
  cloudCanSearchSessionQuery,
  federatedCloudSearchRequest,
  mergeSessionSearch,
  resolveSessionSearchMatch,
  splitSessionSearchTerms,
  type CloudSessionSearchAnswer,
  type FederatedSessionSearchSession,
  type SessionSearchAnswer,
} from '@factory/utils/session-search';

import { getSessionIndex, searchSessionIndex } from './access';
import { databaseFailureMetadata } from './driver';

import type { ActiveOrgVisibility } from '../../auth/src';
import type {
  SessionIndexDaemonSearchOptions,
  SessionIndexDaemonSearchResult,
  SessionIndexFederatedSearchRequest,
  SessionIndexFederatedSearchResult,
  SessionIndexSearchParams,
  SessionIndexSearchScopeOptions,
  SessionSearchHit,
  SessionSearchOptions,
  SessionSearchResult,
  SessionSearchScope,
} from './types';
import type { CloudSyncSessionSearchRequest } from '@factory/common/api/prem';
import type {
  DaemonSearchSessionsRequestParams,
  DaemonSearchSessionsSessionResult,
} from '@factory/droid-sdk-core/protocol/daemon';

/**
 * The session index answering the `SEARCH_SESSIONS` contract while
 * `session_index_search` is on, for `droid search`, the daemon and the
 * desktop's direct disk search; with it off they run the legacy
 * `runDroidSearch`. {@link searchSessionsFederated} adds the cloud's side.
 */

// The legacy engine's default, which the daemon and desktop callers rely on.
const DEFAULT_LIMIT_SESSIONS = 100;

/** One session in the shipped protocol shape, without the index's local fields. */
function sessionResult(
  hit: SessionSearchHit
): DaemonSearchSessionsSessionResult {
  return {
    sessionId: hit.sessionId,
    ...(hit.title === undefined ? {} : { title: hit.title }),
    ...(hit.lastEventAtMs === undefined
      ? {}
      : { updatedAt: hit.lastEventAtMs }),
    hits: hit.hits.map(({ docId, kind, toolName, messageRole, snippets }) => ({
      docId,
      kind,
      ...(toolName === undefined ? {} : { toolName }),
      ...(messageRole === undefined ? {} : { messageRole }),
      snippets: [...snippets],
    })),
  };
}

/** One session with what the index ranked it by, for the merge with the cloud. */
function federatedSession(
  hit: SessionSearchHit
): FederatedSessionSearchSession {
  return {
    ...sessionResult(hit),
    ...(hit.matchScore === undefined ? {} : { matchScore: hit.matchScore }),
    hits: hit.hits.map(
      ({ docId, kind, toolName, messageRole, snippets, score }) => ({
        docId,
        kind,
        ...(toolName === undefined ? {} : { toolName }),
        ...(messageRole === undefined ? {} : { messageRole }),
        snippets: [...snippets],
        ...(score === undefined ? {} : { score }),
      })
    ),
    ...(hit.matchCount === undefined ? {} : { matchCount: hit.matchCount }),
    ...(hit.totals === undefined ? {} : { totals: hit.totals }),
  };
}

/** The local request mapping every caller shares. */
function sessionSearchOptions({
  params,
  options = {},
}: {
  params: SessionIndexSearchParams;
  options?: SessionIndexDaemonSearchOptions & SessionIndexSearchScopeOptions;
}): SessionSearchOptions {
  return {
    query: params.query,
    ...(options.sessionType === undefined
      ? {}
      : { sessionType: options.sessionType }),
    ...(options.sessionTypes === undefined
      ? {}
      : { sessionTypes: options.sessionTypes }),
    ...(options.rootSessionId === undefined
      ? {}
      : { rootSessionId: options.rootSessionId }),
    ...(options.match === undefined ? {} : { match: options.match }),
    ...(options.includeTotals === undefined
      ? {}
      : { includeTotals: options.includeTotals }),
    limit: params.limitSessions ?? DEFAULT_LIMIT_SESSIONS,
    ...(options.maxLimit === undefined ? {} : { maxLimit: options.maxLimit }),
    ...(params.limitHitsPerSession === undefined
      ? {}
      : { limitHitsPerSession: params.limitHitsPerSession }),
    contextChars: params.contextChars ?? DEFAULT_SESSION_SEARCH_CONTEXT_CHARS,
    ...(params.kind === undefined || params.kind === 'all'
      ? {}
      : { kinds: [params.kind] }),
    ...(params.updatedAfterMs === undefined
      ? {}
      : { since: params.updatedAfterMs }),
    ...(params.updatedBeforeMs === undefined
      ? {}
      : { until: params.updatedBeforeMs - 1 }),
    includeArchived: options.includeArchived ?? params.includeArchived === true,
    includeChildren:
      options.includeChildren ?? params.includeChildren !== false,
    includeHidden: options.includeHidden === true,
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    ...(options.excludeSessionIds === undefined ||
    options.excludeSessionIds.length === 0
      ? {}
      : { excludeSessionIds: options.excludeSessionIds }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

/**
 * Search the local index in the scope `droid search` sees: sessions with no
 * organization, the active one's and the ones the user keeps visible, or
 * every session under airgap.
 */
async function searchLocalIndex(
  visibility: ActiveOrgVisibility,
  search: SessionSearchOptions,
  refresh: boolean | undefined
): Promise<SessionSearchResult> {
  const scope: SessionSearchScope = {
    activeOrganizationId: visibility.activeOrganizationId,
    airgapEnabled: visibility.airgapEnabled,
    ...(visibility.additionalOrganizationIds === undefined
      ? {}
      : { additionalOrganizationIds: visibility.additionalOrganizationIds }),
  };
  if (refresh) {
    const availability = await getSessionIndex();
    if (availability.kind === 'ready') await availability.store.refresh();
  }
  return await searchSessionIndex(scope, search);
}

/**
 * Search the local index with `SEARCH_SESSIONS` request options, matching any
 * of the query's terms (a query with no term long enough is one phrase), and
 * answer in the protocol's result shape.
 *
 * `kind` keeps only blocks of that kind (and then no title-only matches),
 * `limitHitsPerSession` keeps a session's newest matching messages, each
 * snippet keeps `contextChars` around its match, and the update window maps to
 * the index's last-event bounds (`updatedBeforeMs` is exclusive).
 */
export async function searchSessionIndexForDaemon(
  visibility: ActiveOrgVisibility,
  params: DaemonSearchSessionsRequestParams,
  options: SessionIndexDaemonSearchOptions = {}
): Promise<SessionIndexDaemonSearchResult> {
  // Any-term matching keeps only terms of three or more characters, so a
  // query without one stays the phrase search it always was.
  const match =
    splitSessionSearchTerms(params.query).length > 0 ? 'terms_any' : undefined;
  const found = await searchLocalIndex(
    visibility,
    sessionSearchOptions({ params, options: { ...options, match } }),
    options.refresh
  );
  const complete = found.stats.exhausted;
  return {
    result: {
      query: params.query,
      sessions: found.hits.map(sessionResult),
      ...(complete ? {} : { complete: false }),
    },
    complete,
  };
}

/**
 * Which of the sessions the cloud returned this device's index holds, so one
 * only the cloud's side matched is still labelled as on this device. Empty
 * when the index cannot be read, which labels by the sides alone.
 */
async function sessionsOnThisDevice(
  cloud: CloudSessionSearchAnswer | undefined
): Promise<ReadonlySet<string>> {
  try {
    const sessionIds = (cloud?.sessions ?? []).map(
      (session) => session.sessionId
    );
    if (sessionIds.length === 0) return new Set();
    const availability = await getSessionIndex();
    if (availability.kind !== 'ready') return new Set();
    const present = new Set(
      availability.store
        .listSessionEntries()
        .map((session) => session.sessionId)
    );
    return new Set(sessionIds.filter((sessionId) => present.has(sessionId)));
  } catch (error) {
    logWarnOnce(
      'session-index-federated-device-sessions-failed',
      'Could not list the sessions on this device for federated search',
      databaseFailureMetadata(error)
    );
    return new Set();
  }
}

/** This device's answer as the merge reads it, with the index's own rank keys. */
function localAnswer(found: SessionSearchResult): SessionSearchAnswer {
  const { stats } = found;
  return {
    sessions: found.hits.map(federatedSession),
    rankKeys: new Map(
      found.hits.map((hit) => [
        hit.sessionId,
        {
          ...(hit.matchScore === undefined
            ? {}
            : { matchScore: hit.matchScore }),
          sessionId: hit.sessionId,
          titleTier: hit.titleTier,
          userMatched: hit.userMatched,
          ...(hit.lastEventAtMs === undefined
            ? {}
            : { lastEventAtMs: hit.lastEventAtMs }),
        },
      ])
    ),
    coverage: {
      complete: stats.exhausted,
      ...(stats.incompleteReason === undefined
        ? {}
        : { reason: stats.incompleteReason }),
    },
    ...(stats.sessionCount === undefined
      ? {}
      : { sessionCount: stats.sessionCount }),
    ...(stats.matchingSessionIds === undefined
      ? {}
      : { matchingSessionIds: stats.matchingSessionIds }),
  };
}

/**
 * Search this device and the cloud together, merged by session.
 *
 * The device side is {@link searchSessionIndexForDaemon}'s scope; the cloud's
 * is the caller's own sessions in the organization the host asks as.
 * Archived sessions are left out and child sessions kept unless the params
 * say otherwise, and the match modes reach both sides: one that cannot honour
 * them reports `unsupported_mode`, as the cloud does for a query of one or two
 * characters, which it is then not asked. The caller supplies the cloud
 * transport, because only it knows where the organization's sessions live.
 * A cloud that fails, or a cancel, leaves the local results and reports the
 * cloud side partial; it never fails the search. A cancel stops the device
 * side and drops the cloud's answer.
 */
export async function searchSessionsFederated({
  visibility,
  params,
  sessionType,
  rootSessionId,
  sessionTypes,
  mode,
  signal,
  searchCloud,
  cloudExcluded = visibility.airgapEnabled,
  refresh = false,
  includeHidden = false,
  excludeSessionIds = [],
  maxLimit,
  deadline,
  includeTotals = false,
  match = resolveSessionSearchMatch({ mode }),
  coordinateAlternatives = false,
}: SessionIndexFederatedSearchRequest & {
  /** Absent when the cloud may not be asked. */
  searchCloud?: (
    request: CloudSyncSessionSearchRequest,
    transportSignal?: AbortSignal
  ) => Promise<CloudSessionSearchAnswer | undefined>;
  cloudExcluded?: boolean;
  /** Model ranking expands local candidates to 4×/80; callers cap displayed rows. */
  coordinateAlternatives?: boolean;
  /** Bring the local index up to date with disk before searching. */
  refresh?: boolean;
  /** Device side only: also sessions with no message a person could see. */
  includeHidden?: boolean;
  /** See SessionSearchOptions.maxLimit. */
  maxLimit?: number;
}): Promise<SessionIndexFederatedSearchResult> {
  const includeArchived = params.includeArchived === true;
  const includeChildren = params.includeChildren !== false;
  const bounded = boundSessionSearchRequest({
    query: params.query,
    limit: params.limitSessions ?? DEFAULT_LIMIT_SESSIONS,
    ...(maxLimit === undefined ? {} : { maxLimit }),
  });
  const kind =
    params.kind === undefined || params.kind === 'all'
      ? undefined
      : params.kind;
  const candidateLimit = coordinateAlternatives
    ? Math.min(80, bounded.limit * 4)
    : bounded.limit;
  const request = federatedCloudSearchRequest({
    query: params.query,
    sessionType,
    sessionTypes,
    rootSessionId,
    limitHitsPerSession: params.limitHitsPerSession,
    contextChars: params.contextChars,
    updatedAfterMs: params.updatedAfterMs,
    updatedBeforeMs: params.updatedBeforeMs,
    includeArchived,
    includeChildren,
    kind,
    mode,
    match,
    excludeSessionIds,
  });
  const cloudQueryable = cloudCanSearchSessionQuery(params.query);
  // Airgap admits no cloud request, whatever transport the host supplied.
  const askCloud =
    visibility.airgapEnabled || !cloudQueryable ? undefined : searchCloud;
  // The host's transport need not stop on abort, so a cancel stops waiting
  // for it rather than holding the search open until the cloud answers.
  const cloudResult = (
    askCloud
      ? new Promise<CloudSessionSearchAnswer | undefined>((resolve, reject) => {
          signal?.throwIfAborted();
          const abort = () => reject(signal?.reason);
          signal?.addEventListener('abort', abort, { once: true });
          void askCloud(request, signal)
            .then(resolve, reject)
            .finally(() => signal?.removeEventListener('abort', abort));
        })
      : Promise.resolve(undefined)
  ).catch((error: unknown): undefined => {
    if (signal?.aborted) return undefined;
    if (
      error instanceof MetaError &&
      error.metadata?.source === 'session-search-query'
    )
      throw error;
    logWarnOnce(
      'session-index-federated-cloud-failed',
      'Cloud session search failed; showing local results',
      databaseFailureMetadata(error)
    );
    return undefined;
  });
  const [local, cloud] = await Promise.all([
    searchLocalIndex(
      visibility,
      sessionSearchOptions({
        params: { ...params, limitSessions: candidateLimit },
        options: {
          sessionType,
          sessionTypes,
          rootSessionId,
          includeArchived,
          includeChildren,
          includeHidden,
          excludeSessionIds,
          includeTotals,
          match,
          maxLimit: coordinateAlternatives ? 80 : maxLimit,
          ...(deadline === undefined ? {} : { deadline }),
          ...(mode === undefined ? {} : { mode }),
          ...(signal === undefined ? {} : { signal }),
        },
      }),
      refresh
    ),
    cloudResult,
  ]);
  signal?.throwIfAborted();
  const result = mergeSessionSearch({
    query: coordinateAlternatives ? params.query : params.query.trim(),
    match,
    limit: candidateLimit,
    coordinateAlternatives,
    limitHitsPerSession: request.limitHitsPerSession,
    onThisDevice: await sessionsOnThisDevice(cloud),
    titlesSearched: kind === undefined,
    local: { answers: [localAnswer(local)] },
    cloud: {
      answers: [cloud],
      ...(cloudQueryable
        ? {}
        : {
            unavailableReason: CloudSessionSearchCoverageReason.UnsupportedMode,
          }),
      ...(cloudExcluded ? { excluded: true } : {}),
    },
  });
  return { result };
}
