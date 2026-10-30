import { PremAuthEndpoint } from '../enums';

/** Current JSON format stored in Prem's user-preferences snapshot. */
export const USER_PREFERENCES_SCHEMA_VERSION = 1 as const;

/** Maximum UTF-8 size of a compact serialized user-preferences PUT request. */
export const USER_PREFERENCES_REQUEST_MAX_BYTES = 1024;

/** Version of the Prem native-client federated authentication protocol. */
export const PREM_FEDERATED_AUTH_PROTOCOL_VERSION = 1;

/**
 * Sub-organization target sent from Prem to the global authorization endpoint.
 * The active-organization header identifies the root actor, not the target.
 */
export const PREM_TARGET_SUB_ORGANIZATION_QUERY_PARAM =
  'targetSubOrganizationId';

/**
 * Desktop settings deep-link parameter carrying the sealed ticket the
 * signed-in user redeems to finish a Bitbucket connection.
 */
export const PREM_BITBUCKET_TICKET_QUERY_PARAM = 'bitbucketTicket';
/** Selects the organization completion route; absent for personal connections. */
export const PREM_BITBUCKET_INTEGRATION_QUERY_PARAM = 'bitbucketIntegration';
/** The organization that started the attempt; its ticket redeems only there. */
export const PREM_BITBUCKET_ORGANIZATION_QUERY_PARAM = 'bitbucketOrganization';

/** Caller-authenticated Prem counterpart of metadata-only session registration. */
export const PREM_SESSION_METADATA_PATH =
  '/api/apps/cloud-sync/sessions/metadata';

/** Prem counterpart of the hosted session batch route. */
export const PREM_CLOUD_SYNC_SESSION_BATCH_PATH =
  '/api/apps/cloud-sync/sessions/batch';

export const CLOUD_SYNC_BATCH_MAX_OPERATIONS = 100;
export const CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION = 100;
/**
 * Messages appended across a whole batch. Each message is its own write, so
 * this bounds one request's work independently of its byte size.
 */
export const CLOUD_SYNC_BATCH_MAX_MESSAGES = 500;
/**
 * Whole-request cap for a session batch, kept well under Vercel's 4.5 MB
 * function payload limit so the hosted route rejects with its own 413.
 */
export const CLOUD_SYNC_BATCH_MAX_BYTES = 3 * 1024 * 1024;
/** Serialized-size cap for one transcript message, single or batched. */
export const CLOUD_SYNC_MESSAGE_MAX_BYTES = 1024 * 1024;
/** Most tags a sync-off session metadata registration may carry. */
export const CLOUD_SYNC_SESSION_METADATA_MAX_TAGS = 64;
/**
 * Serialized-size cap for a registration's tags, so every accepted record
 * fits a Firestore document and many fit one batch request.
 */
export const CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES = 64 * 1024;

/** Carries the original client IP only inside an authenticated Prem envelope. */
export const PREM_FORWARDED_CLIENT_IP_HEADER = 'x-factory-prem-client-ip';

/**
 * Authenticates a hosted-backend Edge rewrite to Factory-managed Prem. It only
 * lets Prem trust the forwarded client IP and serve the legacy-path proxy; it
 * grants none of the service privileges the usage-reporting header does.
 */
export const PREM_EDGE_PROXY_SECRET_HEADER = 'x-factory-prem-edge-proxy-secret';

/**
 * Marks a request Prem sends back to the hosted backend on a legacy path so the
 * Edge proxy passes it through instead of rewriting it to Prem again.
 */
export const PREM_LEGACY_PROXY_BYPASS_HEADER = 'x-factory-prem-legacy-proxied';

/** Prem prefix that mirrors hosted-backend paths proxied from the Edge. */
export const PREM_LEGACY_PROXY_PATH_PREFIX = '/api/internal/legacy';

/** Automation run-history listing the hosted backend merges into its own history. */
export const PREM_AUTOMATION_RUN_SESSIONS_PATH =
  '/api/apps/cloud-sync/sessions/by-automation';

/** Canonical HTTP paths for the Prem federated authentication protocol. */
export const PREM_AUTH_ENDPOINT_PATHS = {
  [PremAuthEndpoint.Config]: '/api/auth/config',
  [PremAuthEndpoint.Exchange]: '/api/auth/exchange',
  [PremAuthEndpoint.Logout]: '/api/auth/logout',
  [PremAuthEndpoint.Refresh]: '/api/auth/refresh',
  [PremAuthEndpoint.Whoami]: '/api/auth/whoami',
} as const satisfies Record<PremAuthEndpoint, string>;

/** Longest opaque Cloud Sync cursor a request accepts. */
export const CLOUD_SYNC_CURSOR_MAX_LENGTH = 2048;
