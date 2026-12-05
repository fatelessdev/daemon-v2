import {
  LEGACY_FACTORY_API_VERSION as SHARED_LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION as SHARED_JSONRPC_VERSION,
} from '../../shared/constants';

export const FACTORY_PROTOCOL_VERSION = '1.394.0' as const;

/**
 * A method no worker serves, sent to a worker that has answered nothing to
 * learn its protocol version from the envelope of whatever it answers. Never
 * give it a meaning.
 */
export const PROTOCOL_PROBE_METHOD = 'droid.floor_probe_unknown';

export const FACTORY_CLIENT_HEADER = 'X-Factory-Client';

export const FACTORY_SDK_HEADER = 'X-Factory-Sdk';

export const FACTORY_REQUEST_SURFACE_HEADER = 'X-Factory-Request-Surface';

export const FACTORY_EXEC_OUTPUT_FORMAT_HEADER = 'X-Factory-Exec-Output-Format';
export const FACTORY_EXEC_INPUT_FORMAT_HEADER = 'X-Factory-Exec-Input-Format';

export const FACTORY_CLIENT_VERSION = 'X-Client-Version';

export const ACTIVE_ORGANIZATION_HEADER = 'X-Factory-Org-Id';

/**
 * Sent by CLI/daemon clients that can parse extended whoami responses
 * (fields beyond the original userId/orgId/region shape). The backend
 * only includes newer fields (e.g. `isEnterprise`) when this header is
 * present, so already-released CLIs with `.strict()` schema validation
 * are not broken by backend additions.
 */
export const WHOAMI_EXTENDED_RESPONSE_HEADER = 'X-Factory-Whoami-Extended';

/**
 * Carries a backend-signed session attribution claim on the daemon's whoami
 * request for a relay connection. The backend returns the verified label as
 * `attribution` and omits it when the claim does not verify; it never
 * changes the identity or status of the response.
 */
export const SESSION_ATTRIBUTION_HEADER = 'X-Factory-Session-Attribution';

export const LEGACY_FACTORY_API_VERSION = SHARED_LEGACY_FACTORY_API_VERSION;

export const JSONRPC_VERSION = SHARED_JSONRPC_VERSION;

/** Tool id for the session-configured pull-request manifest submission tool. */
export const SUBMIT_PULL_REQUEST_LAYER_MANIFEST_CLI_TOOL_ID =
  'submit-pull-request-layer-manifest-cli';

/** Value of an automation's `deliverToSessionId` that names the calling session. */
export const CURRENT_SESSION_REFERENCE = 'current';

/**
 * The run targets any remote automation, chained ones included, may name; the
 * backend's `getChainTargetShapeRejection` admits them all. The automation
 * tool text repeats this list in several places, and one owner keeps the
 * copies from drifting.
 */
export const REMOTE_RUN_TARGETS =
  'a Factory-managed computer, a self-hosted computer, or a Factory Environment';

export const SLACK_TRIGGER_ON_DESCRIPTION =
  'Slack events that start a run: "user_messages", "bot_messages", or "emoji_reactions" (a person adding a listed reaction emoji to a message starts a run on that message). At least one; never pass it with messageSource. Keywords and exclusions filter messages only.';

// Mirrors the backend's per-automation cap on wildcard channel rules
// (`SLACK_CHANNEL_PATTERN_MAX_COUNT`), which this package cannot import.
export const SLACK_CHANNEL_PATTERN_MAX_COUNT = 25;
