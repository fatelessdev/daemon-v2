import {
  CloudSyncSessionSearchQuerySchema,
  CloudSyncSessionSearchCoverageSchema,
  CloudSessionSearchCoverageReason,
} from '@factory/common/api/prem';
import {
  MAX_SESSION_SEARCH_CONTEXT_CHARS,
  MIN_SESSION_SEARCH_QUERY_LENGTH,
} from '@factory/common/session';
import {
  DaemonSearchSessionsResultSchema,
  SessionSearchDocKind,
} from '@factory/droid-sdk-core/protocol/daemon';

import { SessionSearchSource } from './enums';
import {
  boundSessionSearchRequest,
  planSessionSearchRegex,
  splitSessionSearchTerms,
} from './query';
import { compareSessionSearchRank, sessionSearchTitleTier } from './rank';
import {
  sessionSearchTermRelevance,
  highlightSessionSearchTerms,
  foldSessionSearchText,
  sessionSearchSnippetText,
} from './snippet';

import type {
  CloudSessionSearchAnswer,
  CloudSessionSearchRoute,
  FederatedSearchSide,
  FederatedSessionSearchResult,
  FederatedSessionSearchSession,
  SessionSearchRankKey,
  SessionSearchSideAnswers,
  SessionSearchTitleTier,
} from './types';
import type {
  CloudSyncSessionSearchCoverage,
  CloudSyncSessionSearchRequest,
} from '@factory/common/api/prem';
import type { DaemonSearchSessionsSessionResult } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * How this device's and the cloud's answers to one session search become
 * one: exact matches merged by session in the shared
 * `compareSessionSearchRank` order.
 */

/**
 * Whether a cloud request is one the cloud can answer: a query of at least
 * the trigram length. A regex is the cloud's to judge, since it answers a
 * literal alternation and declines the rest itself.
 */
export function cloudCanSearchSessionQuery(query: string): boolean {
  return query.trim().length >= MIN_SESSION_SEARCH_QUERY_LENGTH;
}

/**
 * The rank keys of a cloud session: the title tier by the shared rule, at
 * least the containing tier when the cloud said the title matched. The cloud
 * never says which matches a user wrote, and capped display hits cannot
 * establish it, so a cloud session is never user-matched.
 */
function derivedRankKey(
  session: FederatedSessionSearchSession,
  query: string,
  titleMatched: boolean,
  match: CloudSyncSessionSearchRequest['match']
): SessionSearchRankKey {
  const tier = titleMatched ? sessionSearchTitleTier(session.title, query) : 0;
  return {
    sessionId: session.sessionId,
    ...(match === 'terms_any'
      ? {
          matchScore:
            session.matchScore ??
            Math.max(
              sessionSearchTermRelevance(
                [
                  session.title ?? '',
                  ...session.hits.flatMap((hit) =>
                    hit.snippets.map(sessionSearchSnippetText)
                  ),
                ],
                query
              ).score,
              ...session.hits.map((hit) => hit.score ?? 0)
            ),
        }
      : {}),
    titleTier: titleMatched && tier === 0 ? 1 : tier,
    userMatched: false,
    ...(session.updatedAt === undefined
      ? {}
      : { lastEventAtMs: session.updatedAt }),
  };
}

/**
 * The match mode both sides of a federated search use: an explicit match, or
 * any-term matching unless the caller chose a legacy mode.
 */
export function resolveSessionSearchMatch({
  match,
  mode,
}: {
  match?: CloudSyncSessionSearchRequest['match'];
  mode?: CloudSyncSessionSearchRequest['mode'];
}): CloudSyncSessionSearchRequest['match'] {
  return match ?? (mode === undefined ? 'terms_any' : undefined);
}

function maxTier(
  a: SessionSearchTitleTier,
  b: SessionSearchTitleTier
): SessionSearchTitleTier {
  return a >= b ? a : b;
}

/** Highlights every term of an any-term query in a session's snippets. */
function highlighted(
  session: FederatedSessionSearchSession,
  query: string
): FederatedSessionSearchSession {
  return {
    ...session,
    hits: session.hits.map((hit) => ({
      ...hit,
      snippets: hit.snippets.map((snippet) =>
        highlightSessionSearchTerms(snippet, query)
      ),
    })),
  };
}

/** The same session from two answers of one side: their hits united, the earlier's fields first. */
function unitedSession(
  prior: FederatedSessionSearchSession,
  next: FederatedSessionSearchSession
): FederatedSessionSearchSession {
  const matchScore = Math.max(prior.matchScore ?? -1, next.matchScore ?? -1);
  const title = prior.title ?? next.title;
  const updatedAt = prior.updatedAt ?? next.updatedAt;
  return {
    ...next,
    ...prior,
    ...(title === undefined ? {} : { title }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(matchScore < 0 ? {} : { matchScore }),
    hits: [
      ...prior.hits,
      ...next.hits.filter(
        (hit) => !prior.hits.some((seen) => seen.docId === hit.docId)
      ),
    ],
  };
}

function betterRankKey(
  a: SessionSearchRankKey,
  b: SessionSearchRankKey
): SessionSearchRankKey {
  const lastEventAtMs = Math.max(a.lastEventAtMs ?? -1, b.lastEventAtMs ?? -1);
  return {
    sessionId: a.sessionId,
    titleTier: maxTier(a.titleTier, b.titleTier),
    userMatched: a.userMatched || b.userMatched,
    ...(a.matchScore === undefined && b.matchScore === undefined
      ? {}
      : { matchScore: Math.max(a.matchScore ?? 0, b.matchScore ?? 0) }),
    ...(lastEventAtMs < 0 ? {} : { lastEventAtMs }),
  };
}

/**
 * One side's answers as one side of the merge: sessions united across its
 * windows and type facets, each ranked by the source's own keys or, when it
 * sent none, keys derived from what it returned. A missing answer or one
 * still pending leaves the side partial.
 */
function sideOf({
  side,
  query,
  match,
}: {
  side: SessionSearchSideAnswers;
  query: string;
  match: CloudSyncSessionSearchRequest['match'];
}): FederatedSearchSide {
  const sessions = new Map<string, FederatedSessionSearchSession>();
  const rankKeys = new Map<string, SessionSearchRankKey>();
  let complete = (side.pending ?? 0) === 0;
  let reason: CloudSessionSearchCoverageReason | undefined;
  for (const answer of side.answers) {
    if (answer === undefined) {
      complete = false;
      reason ??=
        side.unavailableReason ??
        CloudSessionSearchCoverageReason.SourceUnavailable;
      continue;
    }
    if (answer.coverage?.complete === false) {
      complete = false;
      reason ??= answer.coverage.reason;
    }
    const titleMatched = new Set(
      answer.titleMatchedSessionIds ??
        answer.sessions
          .filter((session) => sessionSearchTitleTier(session.title, query) > 0)
          .map((session) => session.sessionId)
    );
    for (const session of answer.sessions) {
      const { sessionId } = session;
      const key =
        answer.rankKeys?.get(sessionId) ??
        derivedRankKey(session, query, titleMatched.has(sessionId), match);
      const shown =
        match === 'terms_any' ? highlighted(session, query) : session;
      const prior = sessions.get(sessionId);
      sessions.set(sessionId, prior ? unitedSession(prior, shown) : shown);
      const priorKey = rankKeys.get(sessionId);
      rankKeys.set(sessionId, priorKey ? betterRankKey(priorKey, key) : key);
    }
  }
  const [only, ...others] = side.answers;
  const single = others.length === 0 ? only : undefined;
  // Every matching session is known only when each answer named them all.
  const matching = side.answers.every(
    (answer) => answer?.matchingSessionIds !== undefined
  )
    ? [
        ...new Set(
          side.answers.flatMap((answer) => answer?.matchingSessionIds ?? [])
        ),
      ]
    : undefined;
  return {
    sessions: [...sessions.values()],
    rankKeys,
    complete,
    ...(reason === undefined ? {} : { reason }),
    ...(single?.coverage?.searchedBackTo === undefined
      ? {}
      : { searchedBackTo: single.coverage.searchedBackTo }),
    ...(!complete || single?.coverage?.completeAsOf === undefined
      ? {}
      : { completeAsOf: single.coverage.completeAsOf }),
    ...(single?.sessionCount === undefined
      ? {}
      : { sessionCount: single.sessionCount }),
    ...(matching === undefined ? {} : { matchingSessionIds: matching }),
    ...(side.excluded ? { excluded: true } : {}),
  };
}

function coverageOf(side: FederatedSearchSide) {
  return {
    complete: side.excluded === true || side.complete,
    ...(side.reason === undefined ? {} : { reason: side.reason }),
    ...(side.searchedBackTo === undefined
      ? {}
      : { searchedBackTo: side.searchedBackTo }),
    ...(side.completeAsOf === undefined
      ? {}
      : { completeAsOf: side.completeAsOf }),
  };
}

function mergeSides({
  query,
  local,
  cloud,
  limit,
  onThisDevice,
  titlesSearched,
  coordinateAlternatives,
}: {
  query: string;
  local: FederatedSearchSide;
  cloud: FederatedSearchSide;
  limit: number;
  titlesSearched: boolean;
  coordinateAlternatives: boolean;
  onThisDevice: ReadonlySet<string>;
}): FederatedSessionSearchResult {
  const merged = new Map<
    string,
    {
      session: FederatedSessionSearchSession;
      rank: SessionSearchRankKey;
      source: SessionSearchSource;
    }
  >();
  const plan = coordinateAlternatives
    ? planSessionSearchRegex(query)
    : undefined;
  const alternatives = new Map<string, RegExp>();
  for (const source of plan?.ok ? plan.alternatives : []) {
    const literal = planSessionSearchRegex(source);
    const key =
      literal.ok && literal.literalQuery !== undefined
        ? `literal:${literal.literalQuery.toLowerCase()}`
        : `regex:${source}`;
    alternatives.set(key, new RegExp(source, 'ui'));
  }
  const scores = new Map<string, Set<string>>();
  if (alternatives.size > 1)
    for (const session of [...local.sessions, ...cloud.sessions]) {
      const matched = scores.get(session.sessionId) ?? new Set<string>();
      const texts = [
        titlesSearched ? (session.title ?? '') : '',
        ...session.hits.flatMap((hit) =>
          hit.snippets.map(sessionSearchSnippetText)
        ),
      ].filter((text) => text.length <= MAX_SESSION_SEARCH_CONTEXT_CHARS);
      for (const [key, regex] of alternatives)
        if (texts.some((text) => regex.test(text))) matched.add(key);
      scores.set(session.sessionId, matched);
    }
  const rankOf = (side: FederatedSearchSide, sessionId: string) =>
    side.rankKeys.get(sessionId) ?? {
      sessionId,
      titleTier: 0 as const,
      userMatched: false,
    };
  for (const session of local.sessions) {
    merged.set(session.sessionId, {
      session,
      rank: rankOf(local, session.sessionId),
      source: SessionSearchSource.Local,
    });
  }
  for (const session of cloud.sessions) {
    const rank = rankOf(cloud, session.sessionId);
    const mine = merged.get(session.sessionId);
    if (!mine) {
      merged.set(session.sessionId, {
        session,
        rank,
        source: onThisDevice.has(session.sessionId)
          ? SessionSearchSource.Both
          : SessionSearchSource.Cloud,
      });
      continue;
    }
    const lastEventAtMs = Math.max(
      mine.rank.lastEventAtMs ?? -1,
      rank.lastEventAtMs ?? -1
    );
    const title = mine.session.title ?? session.title;
    const {
      matchCount: _matchCount,
      totals: _totals,
      ...uncounted
    } = mine.session;
    merged.set(session.sessionId, {
      session: {
        // Hits taken from the cloud leave this device's counts behind.
        ...(mine.session.hits.length === 0
          ? { ...uncounted, hits: session.hits }
          : mine.session),
        ...(title === undefined ? {} : { title }),
        ...(lastEventAtMs < 0 ? {} : { updatedAt: lastEventAtMs }),
      },
      rank: {
        sessionId: session.sessionId,
        titleTier: maxTier(mine.rank.titleTier, rank.titleTier),
        ...(mine.rank.matchScore === undefined && rank.matchScore === undefined
          ? {}
          : {
              matchScore: Math.max(
                mine.rank.matchScore ?? 0,
                rank.matchScore ?? 0,
                sessionSearchTermRelevance(
                  [
                    titlesSearched ? (mine.session.title ?? '') : '',
                    ...mine.session.hits.flatMap((hit) => hit.snippets),
                    ...session.hits.flatMap((hit) => hit.snippets),
                  ].map(sessionSearchSnippetText),
                  query
                ).score
              ),
            }),
        userMatched: mine.rank.userMatched || rank.userMatched,
        ...(lastEventAtMs < 0 ? {} : { lastEventAtMs }),
      },
      source: SessionSearchSource.Both,
    });
  }
  const sessions = [...merged.values()]
    .sort(
      (a, b) =>
        (scores.get(b.session.sessionId)?.size ?? 0) -
          (scores.get(a.session.sessionId)?.size ?? 0) ||
        compareSessionSearchRank(a.rank, b.rank)
    )
    .slice(0, Math.max(0, limit))
    .map(({ session, rank, source }) => ({
      ...session,
      source,
      ...(rank.matchScore === undefined ? {} : { matchScore: rank.matchScore }),
    }));
  return {
    query,
    sessions,
    sessionCount: {
      count: Math.max(
        new Set([
          ...(local.matchingSessionIds ??
            local.sessions.map((session) => session.sessionId)),
          ...(cloud.matchingSessionIds ??
            cloud.sessions.map((session) => session.sessionId)),
        ]).size,
        local.sessionCount?.count ?? 0
      ),
      // The cloud is asked for no session limit, so a complete cloud side
      // returned every session it matched.
      exact:
        local.sessionCount?.exact === true &&
        (cloud.excluded === true ||
          (local.matchingSessionIds !== undefined && cloud.complete)),
    },
    coverage: { local: coverageOf(local), cloud: coverageOf(cloud) },
    ...(local.complete && (cloud.complete || cloud.excluded)
      ? {}
      : { complete: false }),
  };
}

/**
 * Merge this device's and the cloud's answers to one session search into one
 * result, the one way every client does: the palette, `droid search` and the
 * session search tool. Callers only fetch their sources and pass what each
 * answered; this owns the rest.
 *
 * Each side's answers (its windows and type facets) are united by session
 * first. A session found on both sides then shows once, with its local hits
 * (the cloud's when it has none here), since a hit is identified only within
 * its own side, and ranks by the better of its two keys: the higher title
 * tier, a user match on either side, the newer last message. A session only
 * the cloud returned is still on both when `onThisDevice` holds it. Sessions
 * are in `compareSessionSearchRank` order, capped at `limit` sessions and
 * `limitHitsPerSession` hits each, and the coverage of both sides decides
 * whether the result is complete.
 */
export function mergeSessionSearch({
  query,
  local,
  cloud,
  match,
  limit = Number.MAX_SAFE_INTEGER,
  limitHitsPerSession,
  onThisDevice = new Set(),
  titlesSearched = true,
  coordinateAlternatives = false,
}: {
  query: string;
  local: SessionSearchSideAnswers;
  cloud: SessionSearchSideAnswers;
  /** The match both sides ran; any-term matching ranks by term relevance. */
  match: CloudSyncSessionSearchRequest['match'];
  limit?: number;
  limitHitsPerSession?: number;
  /** False when the request searched only some message kinds, which never include titles. */
  titlesSearched?: boolean;
  /** Model recall ranks distinct validated regex alternatives before the usual tie order. */
  coordinateAlternatives?: boolean;
  /** Every session this device holds, whatever its side returned. */
  onThisDevice?: ReadonlySet<string>;
}): FederatedSessionSearchResult {
  const merged = mergeSides({
    query,
    local: sideOf({ side: local, query, match }),
    cloud: sideOf({ side: cloud, query, match }),
    limit,
    onThisDevice,
    titlesSearched,
    coordinateAlternatives: coordinateAlternatives && match === 'regex',
  });
  return limitHitsPerSession === undefined
    ? merged
    : {
        ...merged,
        sessions: merged.sessions.map((session) => ({
          ...session,
          hits: session.hits.slice(0, Math.max(0, limitHitsPerSession)),
        })),
      };
}

/**
 * The cloud side's request for one federated search, the same from the
 * daemon, the CLI and the web palette: the shared bounds, the update window,
 * archived sessions opt-in and child sessions opt-out, the block kind, the
 * match mode and the excluded sessions. Cloud requests are lexical-only.
 * It is not validated here: the cloud validates it and explains what it
 * rejects, such as a query that is too long.
 */
export function federatedCloudSearchRequest({
  query,
  limitHitsPerSession,
  contextChars,
  updatedAfterMs,
  updatedBeforeMs,
  includeArchived = false,
  includeChildren = true,
  kind,
  mode = 'literal',
  match,
  excludeSessionIds = [],
  sessionType,
  sessionTypes,
  rootSessionId,
}: {
  query: string;
  limitHitsPerSession?: number;
  contextChars?: number;
  updatedAfterMs?: number;
  updatedBeforeMs?: number;
  includeArchived?: boolean;
  includeChildren?: boolean;
  kind?: SessionSearchDocKind;
  mode?: CloudSyncSessionSearchRequest['mode'];
  match?: CloudSyncSessionSearchRequest['match'];
  excludeSessionIds?: readonly string[];
  sessionType?: CloudSyncSessionSearchRequest['sessionType'];
  sessionTypes?: Readonly<CloudSyncSessionSearchRequest['sessionTypes']>;
  rootSessionId?: string;
}): CloudSyncSessionSearchRequest {
  const bounded = boundSessionSearchRequest({
    query,
    limitHitsPerSession,
    contextChars,
  });
  return {
    query: mode === 'regex' || match === 'regex' ? query : bounded.query,
    ...(sessionType === undefined ? {} : { sessionType }),
    ...(sessionTypes === undefined ? {} : { sessionTypes: [...sessionTypes] }),
    ...(rootSessionId === undefined ? {} : { rootSessionId }),
    limitHitsPerSession: bounded.limitHitsPerSession,
    contextChars: bounded.contextChars,
    updatedAfterMs,
    updatedBeforeMs,
    includeArchived,
    includeChildren,
    ...(kind === undefined ? {} : { kind }),
    mode,
    match,
    caseSensitive: false,
    wholeWord: false,
    ...(excludeSessionIds.length === 0
      ? {}
      : { excludeSessionIds: [...excludeSessionIds] }),
  };
}

/** The request as query parameters; a GET search knows no exclusion, so its answer is filtered instead. */
function cloudSessionSearchQueryParams(
  request: CloudSyncSessionSearchRequest
): URLSearchParams {
  const params = new URLSearchParams();
  const allowed = new Set(Object.keys(CloudSyncSessionSearchQuerySchema.shape));
  for (const [key, value] of Object.entries(request)) {
    if (!allowed.has(key) || value === undefined) continue;
    params.set(key, String(value));
  }
  return params;
}

/**
 * Whether a legacy engine (a GET search, or a daemon without the session
 * index), which matches case-insensitive literals only, can answer.
 */
export function legacySessionSearchHonours(
  request: CloudSyncSessionSearchRequest
): boolean {
  const terms =
    request.match === 'terms_any'
      ? splitSessionSearchTerms(request.query)
      : undefined;
  return (
    (terms === undefined ||
      (terms.length === 1 &&
        foldSessionSearchText(terms[0] ?? '') ===
          // deepcode ignore HTTPSourceWithUncheckedType: request is a typed CloudSyncSessionSearchRequest built by the client; query is a z.string(), not HTTP input
          foldSessionSearchText(request.query.trim()))) &&
    request.sessionTypes === undefined &&
    request.rootSessionId === undefined &&
    (request.sessionType === undefined || request.sessionType === 'all') &&
    request.mode !== 'regex' &&
    request.match !== 'regex' &&
    !request.caseSensitive &&
    !request.wholeWord &&
    request.includeChildren !== false &&
    !request.includeArchived
  );
}

/**
 * A GET answer as a cloud response: the hosted search, or a Prem built before
 * POST search. It ranks by its own title score, scans a bounded set of recent
 * sessions and knows neither the match modes nor the shared rank keys, so it
 * is always partial, and a mode it cannot honour is reported unsupported
 * rather than answered as a literal.
 */
function getSearchResponse(
  body: unknown,
  request: CloudSyncSessionSearchRequest
): CloudSessionSearchAnswer | undefined {
  if (!legacySessionSearchHonours(request)) {
    return {
      query: request.query,
      sessions: [],
      coverage: {
        complete: false,
        reason: CloudSessionSearchCoverageReason.UnsupportedMode,
      },
    };
  }
  const parsed = DaemonSearchSessionsResultSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const titleMatches = (session: DaemonSearchSessionsSessionResult) =>
    sessionSearchTitleTier(session.title, request.query) > 0;
  const sessions = parsed.data.sessions
    .filter(
      (session) => !request.excludeSessionIds?.includes(session.sessionId)
    )
    // A GET search does not escape `&` in its snippets, which the shared
    // snippet decoder expects.
    .map((session) => ({
      ...session,
      hits: session.hits
        .filter(
          (hit) => request.kind === undefined || hit.kind === request.kind
        )
        .map((hit) => ({
          ...hit,
          snippets: hit.snippets.map((snippet) =>
            snippet.replaceAll('&', '&amp;')
          ),
        })),
    }))
    // A GET search ignores `kind`: a session left without a hit of the
    // requested kind matched only by its title, which a kind filter excludes
    // as the indexed search does.
    .filter((session) => request.kind === undefined || session.hits.length > 0);
  const reported = CloudSyncSessionSearchCoverageSchema.safeParse(
    typeof body === 'object' && body !== null && 'coverage' in body
      ? body.coverage
      : undefined
  );
  const coverage: CloudSyncSessionSearchCoverage = {
    ...(reported.success ? reported.data : {}),
    complete: false,
    reason:
      reported.success && reported.data.reason !== undefined
        ? reported.data.reason
        : CloudSessionSearchCoverageReason.ScanBudget,
  };
  return {
    query: parsed.data.query,
    sessions,
    titleMatchedSessionIds: sessions
      .filter(titleMatches)
      .map((session) => session.sessionId),
    coverage,
  };
}

/**
 * The one routing rule every client applies to session search. An
 * organization with a Prem host searches Prem directly, by POST so the query
 * stays out of URLs. Any other (an organization still on Firestore) keeps the
 * hosted GET search as its cloud side. Which URL serves each is the
 * transport's endpoint registry's.
 */
export function cloudSessionSearchRoute({
  premBaseHost,
}: {
  premBaseHost: string | undefined;
}): CloudSessionSearchRoute {
  // A POST answer streams; `streamCloudSessionSearch` reads it.
  return premBaseHost
    ? {
        call: (request) => ({ method: 'POST', body: request }),
        response: () => undefined,
      }
    : {
        call: (request) => ({
          method: 'GET',
          query: cloudSessionSearchQueryParams(request),
        }),
        response: getSearchResponse,
      };
}
