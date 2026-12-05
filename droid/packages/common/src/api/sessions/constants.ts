import { MAX_MESSAGE_MENTIONS } from '@factory/droid-sdk-core/protocol/sessionV2';

export const DEFAULT_SESSIONS_INITIAL_LIMIT = 20;
export const MAX_SESSIONS_PAGE_SIZE = 200;
export const SESSION_TITLE_MAX_LENGTH = 1000;

/** Metadata-only registration, including when transcript sync is disabled. */
export const SESSION_METADATA_PATH = '/api/sessions/metadata';

/**
 * Most members one read of a shared session returns, earliest first; the rest
 * only count toward its total.
 */
export const MAX_SHARED_SESSION_MEMBERS = 50;

/** Most active pending invitations allowed on one session at a time. */
export const MAX_SESSION_PENDING_INVITES = 50;

/** Most active pending session or workstream invitations returned for one user. */
export const MAX_USER_PENDING_SESSION_INVITES = 50;

/** Lifetime of a pending session or workstream invitation before it expires (7 days). */
export const SESSION_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimum interval between explicit resends for one pending invite (5 min). */
export const SESSION_INVITE_RESEND_COOLDOWN_MS = 5 * 60_000;

/** Minimum interval before reopening a recently notified canceled/declined invite (1 min). */
export const SESSION_INVITE_REINVITE_COOLDOWN_MS = 60_000;

/** Error code of the 503 when Prem has not yet rolled out pending invite routes. */
export const SESSION_INVITES_UNAVAILABLE_ERROR_CODE =
  'session_invites_unavailable';

/** Error code of the 404 when no matching pending invite exists. */
export const SESSION_INVITE_NOT_FOUND_ERROR_CODE = 'session_invite_not_found';

/** Error code of the 409 when an invite is no longer pending (canceled, declined, or voided). */
export const SESSION_INVITE_NOT_PENDING_ERROR_CODE =
  'session_invite_not_pending';

/** Error code of the 409 when an invitation's TTL elapsed before it was accepted or modified. */
export const SESSION_INVITE_EXPIRED_ERROR_CODE = 'session_invite_expired';

/** Error code of the 409 when declining, canceling, resending, or changing an already-accepted invite. */
export const SESSION_INVITE_ALREADY_ACCEPTED_ERROR_CODE =
  'session_invite_already_accepted';

/** Error code of the 409 when an invite's session surface became private or invalid at accept time. */
export const SESSION_INVITE_NO_LONGER_VALID_ERROR_CODE =
  'session_invite_no_longer_valid';

/** Error code of the 409 when an invite's role changed after the recipient loaded it. */
export const SESSION_INVITE_UPDATED_ERROR_CODE = 'session_invite_updated';

/** Error code of the 409 when a session already holds `MAX_SESSION_PENDING_INVITES` active invites. */
export const SESSION_PENDING_INVITES_LIMIT_REACHED_ERROR_CODE =
  'session_pending_invites_limit_reached';

/** Error code of the 429 when resending or re-inviting within the cooldown window. */
export const SESSION_INVITE_RESEND_COOLDOWN_ERROR_CODE =
  'session_invite_resend_cooldown';

/** Most active pending access requests allowed on one session at a time. */
export const MAX_SESSION_PENDING_ACCESS_REQUESTS = 50;

/** Minimum interval before re-requesting access after a recent denial (1 min). */
export const SESSION_ACCESS_REQUEST_COOLDOWN_MS = 60_000;

/** Error code of the 503 when Prem has not yet rolled out access-request routes. */
export const SESSION_ACCESS_REQUESTS_UNAVAILABLE_ERROR_CODE =
  'session_access_requests_unavailable';

/** Error code of the 404 when no matching pending access request exists. */
export const SESSION_ACCESS_REQUEST_NOT_FOUND_ERROR_CODE =
  'session_access_request_not_found';

/** Error code of the 409 when an access request is no longer pending. */
export const SESSION_ACCESS_REQUEST_NOT_PENDING_ERROR_CODE =
  'session_access_request_not_pending';

/** Error code of the 409 when an access request's TTL elapsed before approval. */
export const SESSION_ACCESS_REQUEST_EXPIRED_ERROR_CODE =
  'session_access_request_expired';

/** Error code of the 409 when denying an already-approved access request. */
export const SESSION_ACCESS_REQUEST_ALREADY_APPROVED_ERROR_CODE =
  'session_access_request_already_approved';

/** Error code of the 409 when a session already holds `MAX_SESSION_PENDING_ACCESS_REQUESTS` active requests. */
export const SESSION_ACCESS_REQUEST_LIMIT_REACHED_ERROR_CODE =
  'session_access_request_limit_reached';

/** Error code of the 429 when re-requesting access within the cooldown window. */
export const SESSION_ACCESS_REQUEST_COOLDOWN_ERROR_CODE =
  'session_access_request_cooldown';

/**
 * Most people one message in a shared session notifies by mentioning them:
 * every mention a stored message can keep, so a full list is never refused.
 */
export const MAX_SESSION_MESSAGE_MENTIONS = MAX_MESSAGE_MENTIONS;

/**
 * Longest message text a mention notification carries; the inbox shows only
 * its first line, so a client sends the start of a longer message.
 */
export const SESSION_MENTION_EXCERPT_MAX_LENGTH = 1000;

/**
 * Error code of the 409 refusing a removal or leave that would leave a shared
 * workstream with no members; the workstream can be archived instead.
 */
export const LAST_WORKSTREAM_MEMBER_ERROR_CODE = 'last_workstream_member';

/**
 * Error code of the 409 refusing a removal, leave or role change that would
 * leave a shared session with members but no owner.
 */
export const LAST_SESSION_OWNER_ERROR_CODE = 'last_session_owner';

/**
 * Error code of the 403 refusing a membership write the acting member's role
 * does not allow: a viewer inviting or removing, a collaborator inviting an
 * owner, or anyone but an owner changing a role, the link's role, or removing
 * someone else where roles are enforced.
 */
export const SESSION_ROLE_FORBIDDEN_ERROR_CODE = 'session_role_forbidden';

/**
 * Error code of the 404 refusing a role change for someone who holds no
 * membership of the session itself.
 */
export const SESSION_MEMBER_NOT_FOUND_ERROR_CODE = 'session_member_not_found';

/**
 * Error code of the 403 refusing a join through a shared session's link that
 * its owner turned off; someone who is already a member is not refused.
 */
export const SESSION_LINK_OFF_ERROR_CODE = 'session_link_off';

/**
 * Error code of the 403 refusing a viewer of a shared session something only
 * its owners and collaborators do: connecting to its computer (minting or
 * verifying a grant, or reaching the computer through the session), changing
 * its surface sync, sending mentions, or changing a workstream's PR auto-fix.
 * A member whose stored role is one this backend does not know is refused
 * as a viewer; one whose role session storage did not report, because it
 * predates member roles, is not. Clients show the session read-only on this
 * code; a join does not lift it.
 */
export const SESSION_VIEWER_READ_ONLY_ERROR_CODE = 'session_viewer_read_only';

/**
 * Error code of the 403 refusing a write that would store a role other than
 * collaborator (an invite as a viewer or owner, a role change, a link role)
 * in an organization whose `shared_session_roles` flag is off.
 */
export const SESSION_ROLES_DISABLED_ERROR_CODE = 'session_roles_disabled';

/**
 * Error code of the 409 refusing a write that would store a role other than
 * collaborator (an invite as a viewer or owner, a role change, a link role)
 * on a workstream, whose members hold no roles to choose between. A member
 * gets it whether the organization's `shared_session_roles` flag is on or
 * off; a workstream invite that names no role is not refused.
 */
export const SESSION_ROLES_UNSUPPORTED_ERROR_CODE = 'session_roles_unsupported';

/**
 * Error code of the 503 for a membership write whose role rules session
 * storage could not confirm it applied, because it predates roles. An invite
 * or link join answered with it left no new membership behind.
 */
export const SESSION_ROLES_UNAVAILABLE_ERROR_CODE = 'session_roles_unavailable';

/** A surface sync change lost a race: the session's link changed after it was read. */
export const SURFACE_LINK_CHANGED_ERROR_CODE = 'surface_link_changed';

/**
 * Error code of the 409 refusing to record someone as the person who started
 * a workstream another person is already a member of.
 */
export const WORKSTREAM_STARTED_BY_OTHER_ERROR_CODE =
  'workstream_started_by_other';

/** Error code of the 409 refusing to archive a user's top-level session. */
export const TOP_LEVEL_SESSION_ARCHIVE_ERROR_CODE = 'top_level_session_archive';

/**
 * Error code of the 402 refusing to start a top-level session because the
 * org has no paid plan.
 */
export const TOP_LEVEL_SESSION_PLAN_REQUIRED_ERROR_CODE =
  'top_level_session_plan_required';

/**
 * Error code of the 403 refusing an invite to a shared session or workstream
 * whose invitee may not use its agent profile.
 */
export const INVITEE_CANNOT_USE_AGENT_PROFILE_ERROR_CODE =
  'invitee_cannot_use_agent_profile';

/**
 * Error code of the 403 refusing an invite to a shared session or workstream
 * whose agent profile can no longer be found, so its access cannot be
 * checked. The value predates shared sessions.
 */
export const WORKSTREAM_AGENT_PROFILE_NOT_FOUND_ERROR_CODE =
  'workstream_agent_profile_not_found';

/**
 * Error code of the 403 refusing a member, or someone joining through a
 * link, who may not use the agent profile a shared session or workstream
 * runs on, or whose profile can no longer be found.
 */
export const SESSION_AGENT_PROFILE_ACCESS_REQUIRED_ERROR_CODE =
  'session_agent_profile_access_required';

/** Hydrates ranked session ids (search hits) into list items. */
export const SESSION_LIST_ITEMS_BY_IDS_PATH = '/api/sessions/by-ids';
/** One request covers a full page of search results; more is a client bug. */
export const MAX_SESSION_LIST_ITEMS_BY_IDS = 100;

/** Session ids per archive-state lookup; one daemon catalog page. */
export const MAX_SESSION_ARCHIVE_STATE_IDS = 200;

/** Ordered session writes, one result per operation. */
export const SESSION_BATCH_PATH = '/api/sessions/batch';

/** Opt-in keeps strict older pin-response readers on the ID-only contract. */
export const PINNED_SESSION_METADATA_HEADER =
  'x-factory-pinned-session-metadata';

/** Public/browser opt-in; the internal Prem service uses the header above. */
export const PINNED_SESSION_METADATA_QUERY = 'includeSessionMetadata';

/** Opt-in keeps strict older message-response readers on the success-only contract. */
export const MESSAGE_CREATED_RESULT_HEADER = 'x-factory-message-created-result';

/**
 * Opt-in for the session versions a create, message, status, title or
 * settings write moved between, and what a refused state write found. Older
 * readers parse those answers strictly, so only a caller that sends it gets
 * them.
 */
export const SESSION_VERSION_RESULT_HEADER = 'x-factory-session-version-result';

/**
 * Public `code` on the workstream launch 404 for an orchestrator session the
 * backend does not hold yet, or not as the profile's: the daemon records the
 * session shortly after it starts, so clients ask again on this code only.
 */
export const WORKSTREAM_LAUNCH_NOT_FOUND_ERROR_CODE =
  'workstream_launch_not_found';
