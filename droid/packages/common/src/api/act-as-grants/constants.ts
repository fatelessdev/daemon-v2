/**
 * Presentation prefix for act-as delegation grants: `fdg-<id>-<secret>`.
 * Distinct from the Factory API key prefix (`fk-`) so the two credential
 * kinds are never confused at parse time.
 */
export const ACT_AS_GRANT_PREFIX = 'fdg-';

/**
 * Short TTL for a minted grant. The grant only needs to live long enough for
 * the manager's client to open the daemon connection; the daemon re-verifies
 * against the backend on connect (and periodically thereafter), so a tight
 * window bounds the blast radius of a leaked grant.
 */
export const ACT_AS_GRANT_TTL_MS = 5 * 60 * 1000;

/**
 * Public `code` on the shared-session grant 403 for a caller who is not a
 * member. Clients offer a link join only for this refusal; other 403s are
 * policy refusals a join cannot fix.
 */
export const SHARED_SESSION_NOT_MEMBER_ERROR_CODE = 'shared_session_not_member';

/**
 * Public `code` on the shared-session grant 409 for a session whose daemon has
 * not created it yet. Clients retry an open only for this conflict; other
 * 409s, such as an unfinished Computer move, need the user.
 */
export const SHARED_SESSION_STILL_STARTING_ERROR_CODE =
  'shared_session_still_starting';
