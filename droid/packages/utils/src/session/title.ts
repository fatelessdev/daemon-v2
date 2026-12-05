import {
  GENERATING_TITLE_PLACEHOLDER,
  SESSION_PLACEHOLDER_TITLE,
  SESSION_TAG_PULL_REQUEST_REVIEW,
} from '@factory/common/session';

import {
  formatPullRequestReference,
  getPullRequestTerms,
  parseSupportedPullRequest,
} from '../git';
import { sanitizeStringToWellFormed } from '../text/unicode';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

const SESSION_PLACEHOLDER_TITLES: readonly string[] = [
  SESSION_PLACEHOLDER_TITLE,
  GENERATING_TITLE_PLACEHOLDER,
];
const NORMALIZED_SESSION_PLACEHOLDER_TITLES = new Set(
  SESSION_PLACEHOLDER_TITLES.map((title) => title.toLowerCase())
);
const SESSION_PLACEHOLDER_TITLE_LENGTHS = new Set(
  SESSION_PLACEHOLDER_TITLES.map((title) => title.length)
);

/** Returns whether a title is one of the transient default session labels. */
export function isSessionPlaceholderTitle(title: string): boolean {
  // The sidebar runs this on every row of every merge pass, so a title is
  // lowercased, which copies it, only when nothing cheaper decides. The length
  // check is exact: lowercasing changes a length only by turning U+0130 into
  // "i\u0307", and no placeholder contains U+0307.
  const trimmed = title.trim();
  if (!SESSION_PLACEHOLDER_TITLE_LENGTHS.has(trimmed.length)) return false;
  return (
    SESSION_PLACEHOLDER_TITLES.includes(trimmed) ||
    NORMALIZED_SESSION_PLACEHOLDER_TITLES.has(trimmed.toLowerCase())
  );
}

/**
 * The title of an automation run's row in run history: the session's own
 * title, or the automation's name while the session still carries a
 * transient default label (or has no session of its own).
 */
export function getAutomationRunTitle(
  title: string | undefined,
  automationName: string | undefined
): string {
  const normalizedTitle = title?.trim();
  if (normalizedTitle && !isSessionPlaceholderTitle(normalizedTitle)) {
    return normalizedTitle;
  }
  return automationName === undefined
    ? 'Automation:'
    : `Automation: ${automationName}`;
}

// Firestore has a 1MB limit per property value; 500 chars is a safe cap for titles.
const MAX_SESSION_TITLE_LENGTH = 500;

/**
 * Returns a title the session stores keep as sent: without U+0000 (which
 * PostgreSQL text and JSONB refuse), capped to MAX_SESSION_TITLE_LENGTH, and
 * free of unpaired surrogates (which .slice on UTF-16 code units can produce,
 * and which Firestore and PostgreSQL both refuse). U+0000 is dropped, where
 * `toStorableJsonb` replaces it: it has no glyph, so a title made only of it
 * is no title.
 */
export function sanitizeSessionTitle(title: string): string {
  return sanitizeStringToWellFormed(
    title.replaceAll('\u0000', '').slice(0, MAX_SESSION_TITLE_LENGTH)
  );
}

/**
 * The title a person gave a session, as the session stores keep it, or
 * undefined when it is blank: nothing is left once it is sanitized and
 * trimmed. A blank title stored as set by a person shows as no title and
 * stops every automatic one, so a writer refuses it instead of storing it.
 */
export function sanitizeManualSessionTitle(title: string): string | undefined {
  const sanitized = sanitizeSessionTitle(title);
  return sanitized.trim() ? sanitized : undefined;
}

/**
 * The formatter for a Code Review chat's automatic titles, which lead with the
 * request under review: `PR #123: <title>` on GitHub, `MR !123: <title>` on
 * GitLab. `prefix` is that leading text, so a caller can leave room for it.
 * Undefined for any other session, and for a request URL on a host the
 * product does not recognise.
 */
export function getPullRequestReviewTitleFormatter(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): { prefix: string; format: (title: string) => string } | undefined {
  const prUrl = tags?.find(
    (tag) => tag.name === SESSION_TAG_PULL_REQUEST_REVIEW
  )?.metadata?.prUrl;
  const pullRequest =
    typeof prUrl === 'string' ? parseSupportedPullRequest(prUrl) : null;
  if (!pullRequest) return undefined;
  const { abbreviation } = getPullRequestTerms(pullRequest.provider);
  const prefix = `${abbreviation} ${formatPullRequestReference(pullRequest)}: `;
  return {
    prefix,
    // A placeholder stays one, so a later retry still replaces it. A title
    // that already has the prefix keeps the one it has.
    format: (title) =>
      isSessionPlaceholderTitle(title) || title.startsWith(prefix)
        ? title
        : `${prefix}${title}`,
  };
}

/**
 * Title-search priority: exact matches before substrings, then non-matches.
 * Use before content relevance or recency, including before limiting results.
 */
export function getSessionTitleMatchScore(
  title: string | undefined,
  query: string
): number {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedTitle = title?.trim().toLowerCase();
  if (!normalizedQuery || !normalizedTitle) return 0;
  if (normalizedTitle === normalizedQuery) return 2;
  return normalizedTitle.includes(normalizedQuery) ? 1 : 0;
}
