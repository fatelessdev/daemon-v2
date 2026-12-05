import { IntegrationType } from '../../../integrations/enums';
import { PremAuthEndpoint } from '../enums';

/** Why Prem refuses text that PostgreSQL jsonb cannot store. */
export const POSTGRES_TEXT_MESSAGE =
  'Must not contain NUL characters or unpaired surrogates';

/** Current JSON format stored in Prem's user-preferences snapshot. */
export const USER_PREFERENCES_SCHEMA_VERSION = 1 as const;

/** Maximum UTF-8 size of a compact serialized user-preferences PUT request. */
export const USER_PREFERENCES_REQUEST_MAX_BYTES = 1024;

/** Installation operator API, authorized only by an installation-scoped operator proof. */
export const PREM_OPERATOR_API_PATH = '/api/internal/prem-operator';

/** Path segment, after the deployment id, of the operator's workflow build status read. */
export const PREM_OPERATOR_WORKFLOW_BUILDS_SEGMENT = 'workflow-builds';

/** Factory-hosted Prem's candidate-only provider pricing cron. */
export const PREM_PROVIDER_PRICE_CHECK_CRON_PATH = '/api/cron/provider-pricing';

/** Version of the Prem native-client federated authentication protocol. */
export const PREM_FEDERATED_AUTH_PROTOCOL_VERSION = 1;

/**
 * Value `1` identifies a response from the native DELETE receiver, including
 * its missing-record errors. An older Prem's unknown-route 404 has no marker.
 */
export const PREM_COMPUTER_DELETE_SUPPORT_HEADER =
  'x-factory-computer-delete-support';

/**
 * Sub-organization target sent from Prem to the global authorization endpoint.
 * The active-organization header identifies the root actor, not the target.
 */
export const PREM_TARGET_SUB_ORGANIZATION_QUERY_PARAM =
  'targetSubOrganizationId';

/**
 * SCM integrations served by a customer-hosted Private deployment that predates
 * `PremWhoamiResponse.scmIntegrations`. Frozen: Private reports providers added
 * later in that field, so never append to this list.
 */
export const PREM_LEGACY_SCM_INTEGRATIONS = [
  IntegrationType.BITBUCKET,
  IntegrationType.BITBUCKET_DC,
  IntegrationType.BITBUCKET_PERSONAL,
] as const;

/** Caller-authenticated Prem counterpart of metadata-only session registration. */
export const PREM_SESSION_METADATA_PATH =
  '/api/apps/cloud-sync/sessions/metadata';

/**
 * Prem's message text search for Global's public search: the search GET's
 * scan, with the phrase in a POST body, where no recorder that keeps URLs
 * sees it.
 */
export const PREM_SESSION_TEXT_SEARCH_PATH =
  '/api/apps/cloud-sync/sessions/search/text';

/** Customer-hosted Prem's deployment cloud SCM app status and management. */
export const SCM_CLOUD_APPS_PATH = '/api/integrations/scm/cloud-apps';

/** Customer-hosted Prem: the signed-in desktop app finishes a provider callback. */
export const SCM_OAUTH_FINISH_PATH = '/api/integrations/oauth/finish';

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
/**
 * Most reactions one session's reaction snapshot may carry. Local admission
 * caps distinct emoji per message, not a session's total, so a large session
 * can exceed this: the CLI then warns once and stops sending its list, and
 * the cloud copy keeps the last list it took until the total drops back.
 */
export const CLOUD_SYNC_MESSAGE_REACTIONS_MAX = 10_000;
/** Most messages one session read returns when it asks for a page. */
export const CLOUD_SYNC_SESSION_READ_MAX_MESSAGES = 500;
/** Messages a paged session read returns when it names no limit. */
export const CLOUD_SYNC_SESSION_READ_DEFAULT_MESSAGES = 100;
/** Most tags a sync-off session metadata registration may carry. */
export const CLOUD_SYNC_SESSION_METADATA_MAX_TAGS = 64;
/**
 * Serialized-size cap for a registration's tags, so every accepted record
 * fits a Firestore document and many fit one batch request.
 */
export const CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES = 64 * 1024;
/** Longest value, in characters, a synced session tag's metadata may hold. */
export const CLOUD_SYNC_SESSION_TAG_METADATA_VALUE_MAX_LENGTH = 4096;

/** Carries the original client IP only inside an authenticated Prem envelope. */
export const PREM_FORWARDED_CLIENT_IP_HEADER = 'x-factory-prem-client-ip';

/**
 * Carries the secret only Factory-managed deployments hold. On a
 * hosted-backend Edge rewrite to Prem, it only lets Prem trust the forwarded
 * client IP and serve the legacy-path proxy. From Prem to the backend, it
 * admits only the profile Slack app routes, alongside the usage-reporting
 * header.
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

/** Most shared usage caps one batch write accepts. */
export const SHARED_USAGE_LIMIT_BATCH_MAX = 100;

/**
 * Largest site icon the favicon proxy returns. Icons are drawn at 12px, so a
 * larger file is not an icon worth sending.
 */
export const SESSION_ARTIFACT_FAVICON_MAX_BYTES = 64 * 1024;

/**
 * Raster types the favicon proxy returns, named from the icon's own bytes
 * rather than the site's `Content-Type`. SVG is never returned.
 */
export const SESSION_ARTIFACT_FAVICON_CONTENT_TYPES = [
  'image/png',
  'image/x-icon',
  'image/gif',
  'image/jpeg',
  'image/webp',
] as const;

/** The smallest limit a workstream can hold, in FSC: 10M. */
export const WORKSTREAM_BUDGET_MIN_FSC = 10_000_000;

/** The largest limit a workstream can hold, in FSC. */
export const WORKSTREAM_BUDGET_MAX_FSC = 1e15;

/** Code on the 403 for a limit change the organization keeps to Owners and Managers. */
export const WORKSTREAM_LIMIT_CHANGES_RESTRICTED_ERROR_CODE =
  'workstream_limit_changes_restricted';

/**
 * Code on the 403 for setting a workstream limit in an organization without
 * Enterprise Controls, which workstream limits are part of.
 */
export const WORKSTREAM_LIMITS_UNAVAILABLE_ERROR_CODE =
  'workstream_limits_unavailable';
