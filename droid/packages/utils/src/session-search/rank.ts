import { SessionSearchDocKind } from '@factory/droid-sdk-core/protocol/daemon';
import {
  isSystemNotice,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { getSessionTitleMatchScore } from '../session/title';
import { foldSessionSearchText } from './snippet';

import type {
  SearchableString,
  SessionSearchRankKey,
  SessionSearchTitleTier,
} from './types';

/**
 * The one order of session-search results, on this device and in the cloud:
 * title tier, then whether the user wrote a match, then the session's newest
 * message time, newest first, then the session id, descending. Matches are
 * not counted. A ranking change swaps {@link compareSessionSearchRank} and
 * the cloud index's SQL twin together.
 */

/**
 * Whether a match in `source` is one a user wrote: message text in a user
 * message. Tool results persist as `user` but are their own kind, harness
 * notices persist as `user` but are the harness's, and the summary's title
 * and working directory are not message text.
 */
export function isSessionSearchUserMatch(source: SearchableString): boolean {
  return (
    source.kind === SessionSearchDocKind.MessageText &&
    source.role === MessageRole.User &&
    !isSystemNotice(source) &&
    source.summaryField === undefined
  );
}

/**
 * A title's tier for a query, both trimmed and folded by the shared case
 * rule, so it agrees with where the query matches the title.
 */
export function sessionSearchTitleTier(
  title: string | undefined,
  query: string
): SessionSearchTitleTier {
  const score = getSessionTitleMatchScore(
    title === undefined ? undefined : foldSessionSearchText(title),
    foldSessionSearchText(query)
  );
  return score >= 2 ? 2 : score >= 1 ? 1 : 0;
}

/** Negative when `a` ranks before `b`, for `Array.prototype.sort`. */
export function compareSessionSearchRank(
  a: SessionSearchRankKey,
  b: SessionSearchRankKey
): number {
  if (a.matchScore !== undefined || b.matchScore !== undefined) {
    return (
      (b.matchScore ?? 0) - (a.matchScore ?? 0) ||
      (b.lastEventAtMs ?? -1) - (a.lastEventAtMs ?? -1) ||
      (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0)
    );
  }
  return (
    b.titleTier - a.titleTier ||
    Number(b.userMatched) - Number(a.userMatched) ||
    (b.lastEventAtMs ?? -1) - (a.lastEventAtMs ?? -1) ||
    (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0)
  );
}
