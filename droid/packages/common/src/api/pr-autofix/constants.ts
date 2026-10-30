/** Session-facing route that lists and upserts a session's PR auto-fix subscriptions. */
export const PR_AUTOFIX_SUBSCRIPTIONS_ENDPOINT =
  '/api/v0/pr-autofix/subscriptions';

/** User route that reads and saves the caller's auto-fix default. */
export const PR_AUTOFIX_DEFAULTS_ENDPOINT = '/api/v0/pr-autofix/defaults';

/** Route that reads a mission's auto-fix state and saves its override. */
export const PR_AUTOFIX_MISSIONS_ENDPOINT = '/api/v0/pr-autofix/missions';

/**
 * Whether a PR a mission agent opens starts with auto-fix on when neither
 * its mission nor its owner chose.
 */
export const PR_AUTOFIX_DEFAULT_ENABLED = true;

/** Most pull requests one mission request may name. */
export const PR_AUTOFIX_MISSION_PR_URL_LIMIT = 200;

/**
 * Forwarded events after which a subscription stops sending until the user
 * turns it off and on again. Each push of a failing fix is a new event, so
 * without a cap an agent that cannot fix a check would loop indefinitely.
 */
export const PR_AUTOFIX_DELIVERY_LIMIT = 50;

/**
 * Tags around a forwarded PR auto-fix message. Chat clients render a tagged
 * user message as a collapsed card titled with its first line.
 */
export const PR_AUTOFIX_MESSAGE_START = '<factory-pr-autofix>';
export const PR_AUTOFIX_MESSAGE_END = '</factory-pr-autofix>';

/**
 * Tags around the note, ahead of any quoted GitHub text, that tells the model
 * the quote is untrusted. Chat clients leave the note out of the card.
 */
export const PR_AUTOFIX_NOTE_START = '<factory-pr-autofix-note>';
export const PR_AUTOFIX_NOTE_END = '</factory-pr-autofix-note>';
