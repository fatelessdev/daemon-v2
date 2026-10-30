import {
  GENERATING_TITLE_PLACEHOLDER,
  SESSION_PLACEHOLDER_TITLE,
} from '@factory/common/session';

import { sanitizeStringToWellFormed } from '../text/unicode';

const NORMALIZED_SESSION_PLACEHOLDER_TITLES = new Set([
  SESSION_PLACEHOLDER_TITLE.toLowerCase(),
  GENERATING_TITLE_PLACEHOLDER.toLowerCase(),
]);

/** Returns whether a title is one of the transient default session labels. */
export function isSessionPlaceholderTitle(title: string): boolean {
  return NORMALIZED_SESSION_PLACEHOLDER_TITLES.has(title.trim().toLowerCase());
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
 * Returns a title safe to write to Firestore: capped to MAX_SESSION_TITLE_LENGTH
 * and free of unpaired surrogates (which .slice on UTF-16 code units can produce
 * and which Firestore rejects with INVALID_ARGUMENT).
 */
export function sanitizeSessionTitle(title: string): string {
  return sanitizeStringToWellFormed(title.slice(0, MAX_SESSION_TITLE_LENGTH));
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
