/** Profile Slack apps one organization may hold, in any state but deleted. */
export const SLACK_PROFILE_APPS_PER_ORG_MAX = 50;

/** Slack's limit on an app's name (`display_information.name`). */
export const SLACK_PROFILE_APP_NAME_MAX_LENGTH = 35;

/** Slack's limit on a bot user's display name, which is its @-handle. */
export const SLACK_PROFILE_APP_HANDLE_MAX_LENGTH = 80;

/** Longest app generation any route or run accepts; Prem issues UUIDs. */
export const SLACK_PROFILE_APP_GENERATION_MAX_LENGTH = 64;

/** Every profile app's name starts with this, so people know it is Factory's. */
export const SLACK_PROFILE_APP_NAME_PREFIX = 'Factory';

/**
 * Slack app ids are an `A` followed by upper-case letters and digits. Ids
 * arrive in untrusted webhook bodies, so anything else is refused, or for a
 * lookup found absent, without a query.
 */
export const SLACK_APP_ID_PATTERN = /^A[A-Z0-9]{1,63}$/;

/**
 * `slackError` of a create whose outcome is unknown: Slack may have created
 * the app, but its id never reached Factory. The create is never sent again
 * on its own; a Manager's Retry sends it again.
 */
export const SLACK_CREATE_OUTCOME_UNKNOWN = 'create_outcome_unknown';

/** `slackError` of a step that found the organization's Slack not connected. */
export const SLACK_MANAGER_ACCESS_MISSING = 'manager_access_missing';

/**
 * `slackError` of a step whose app creator has no usable Slack grant: never
 * granted, revoked, missing a scope, left the organization, or granted for
 * another workspace. Only the creator granting again lets the step run.
 */
export const SLACK_CREATOR_GRANT_MISSING = 'creator_grant_missing';

/**
 * `slackError` of a create whose manager credential could not be checked.
 * No create was sent, so a Retry cannot make a second app.
 */
export const SLACK_MANAGER_ACCESS_CHECK_FAILED = 'manager_access_check_failed';

/** Query parameter `DELETE .../slack-app` reads the generation from. */
export const SLACK_PROFILE_APP_GENERATION_PARAM = 'generation';

/**
 * `slackError` of a create or update Slack refused for its handle, such as
 * one whose derived username Slack reserves.
 */
export const SLACK_HANDLE_REFUSED = 'handle_refused';

/** `slackError` of an install Slack answered without a bot token. */
export const SLACK_INSTALL_NO_BOT_TOKEN = 'install_no_bot_token';

/** Longest Slack approval or install link Factory keeps. */
export const SLACK_APPROVAL_URL_MAX_LENGTH = 2048;

/** Longest Slack approval request id Factory keeps. */
export const SLACK_APPROVAL_REQUEST_ID_MAX_LENGTH = 256;

/** Slack's host; approval and install links must be on it or a subdomain. */
export const SLACK_APPROVAL_URL_HOST = 'slack.com';
