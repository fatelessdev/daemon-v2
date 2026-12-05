import type { PrAutofixUpdateTypes } from './types';

/** Session-facing route that lists and upserts a session's PR auto-fix subscriptions. */
export const PR_AUTOFIX_SUBSCRIPTIONS_ENDPOINT =
  '/api/v0/pr-autofix/subscriptions';

/** User route that reads and saves the caller's auto-fix default. */
export const PR_AUTOFIX_DEFAULTS_ENDPOINT = '/api/v0/pr-autofix/defaults';

/** Route that reads a mission's auto-fix state and saves its override. */
export const PR_AUTOFIX_MISSIONS_ENDPOINT = '/api/v0/pr-autofix/missions';

/** Session-facing route that subscribes, off, a PR the session wrote to. */
export const PR_AUTOFIX_WRITE_SUBSCRIPTIONS_ENDPOINT =
  '/api/v0/pr-autofix/write-subscriptions';

/** Session-facing route that finds the open PRs a pushed branch heads. */
export const PR_AUTOFIX_BRANCH_PULL_REQUESTS_ENDPOINT =
  '/api/v0/pr-autofix/branch-pull-requests';

/** Most repositories, besides the pushed one, a branch lookup may search. */
export const PR_AUTOFIX_BRANCH_BASE_REPOSITORY_LIMIT = 10;

/**
 * Whether a PR a mission agent opens starts with auto-fix on when neither
 * its mission nor its owner chose.
 */
export const PR_AUTOFIX_DEFAULT_ENABLED = true;

/** Most pull requests one mission request may name. */
export const PR_AUTOFIX_MISSION_PR_URL_LIMIT = 200;

/**
 * Forwarded events after which a subscription stops sending until the user
 * turns it off and on again, when neither its mission nor its owner chose.
 * Each push of a failing fix is a new event, so without a cap an agent that
 * cannot fix a check would loop indefinitely.
 */
export const PR_AUTOFIX_DEFAULT_DELIVERY_LIMIT = 250;

/**
 * Forwarded events after which a Slack delegation's subscription pauses. One
 * push often fails two or three required checks or draws a bot review, each
 * its own event, so this allows about two to five fix rounds: enough for the
 * usual last-mile fixes, few enough that a fix the agent cannot make stops
 * quickly instead of posting to the thread again and again. Fixed rather than
 * the owner's default, because the owner is often a service account several
 * people delegate through.
 */
export const PR_AUTOFIX_SLACK_DELEGATION_DELIVERY_LIMIT = 5;

/**
 * The delivery limits an owner or mission may choose. Request policy only:
 * readers accept any positive count, so this list can change.
 */
export const PR_AUTOFIX_DELIVERY_LIMIT_OPTIONS = [
  50, 100, 250, 500, 1000,
] as const;

/**
 * What auto-fix sends when neither the mission nor its owner chose: required
 * check failures, human and bot reviews and comments, and merge conflicts.
 */
export const PR_AUTOFIX_DEFAULT_UPDATE_TYPES: PrAutofixUpdateTypes = {
  failedChecks: true,
  nonRequiredChecks: false,
  reviewsAndComments: true,
  botComments: true,
  mergeConflicts: true,
};

/** Draft PRs start with auto-fix on unless the mission or its owner chose otherwise. */
export const PR_AUTOFIX_DEFAULT_INCLUDE_DRAFT_PRS = true;

/**
 * Tags around a forwarded PR auto-fix message. Chat clients render a tagged
 * user message as a collapsed card titled with its first line.
 */
export const PR_AUTOFIX_MESSAGE_START = '<factory-pr-autofix>';
export const PR_AUTOFIX_MESSAGE_END = '</factory-pr-autofix>';

/**
 * Prefix of the id the backend gives a forwarded PR auto-fix message: the
 * delivery's structured marker, so a reader tells an auto-fix turn by its id
 * rather than by the tags in its text. A daemon takes an id under it only
 * from the backend.
 */
export const PR_AUTOFIX_MESSAGE_ID_PREFIX = 'pr-autofix:';

/**
 * Tags around the note, ahead of any quoted GitHub text, that tells the model
 * the quote is untrusted. Chat clients leave the note out of the card.
 */
export const PR_AUTOFIX_NOTE_START = '<factory-pr-autofix-note>';
export const PR_AUTOFIX_NOTE_END = '</factory-pr-autofix-note>';
