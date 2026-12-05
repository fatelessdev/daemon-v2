import type {
  DefaultToolPackConnectorSlug,
  OrgManagedOAuthConnectorSlug,
  PersonaConnectorSlug,
} from './types';

/** Separates the connector slug from the tool name in connector tool names (`stripe__list_customers`). */
export const CONNECTOR_TOOL_NAME_SEPARATOR = '__';

/** Connector-provider outcomes accepted by the callback protocol. */
export const CONNECTOR_LINK_STATUS = {
  Success: 'success',
  Error: 'error',
  Exit: 'exit',
} as const;

/** Broadcast message discriminants used by connector authorization tabs. */
export const CONNECTOR_LINK_MESSAGE_TYPE = {
  Result: 'CONNECTOR_LINK_RESULT',
} as const;

/**
 * Desktop deep-link authority and path without the leading slash. The desktop
 * protocol handler maps this target back to the in-app settings route.
 */
export const CONNECTOR_DESKTOP_CALLBACK_TARGET = 'settings/connectors/callback';

/**
 * How long the backend honors an authorization's callback after creating its
 * link. A client that remembers a pending authorization forgets it after this
 * long, so the backend must not honor a callback for longer.
 */
export const CONNECTOR_AUTHORIZATION_CALLBACK_LIFETIME_MS = 60 * 60_000;

/**
 * Public `code` on a connector 429, naming whose limit was hit so clients can
 * tell the user and the model who has to wait. The detail and status stay the
 * same as before the code existed, so clients that predate it still parse it.
 */
export const CONNECTOR_RATE_LIMIT_CODE = {
  /** Factory's per-user connector limit. */
  User: 'connector_rate_limited_user',
  /** Factory's per-organization connector limit. */
  Organization: 'connector_rate_limited_org',
  /** The upstream connector provider's limit. */
  Upstream: 'connector_rate_limited_upstream',
} as const;

/**
 * What the new session page's invitation to connect tools reports. Each value
 * names its Statsig event and its Google Analytics event.
 */
export const CONNECTORS_PROMPT_EVENT = {
  /** The page showed the invitation, counted once for each new session. */
  Shown: 'connectors_prompt_shown',
  /** The invitation was pressed. */
  Clicked: 'connectors_prompt_clicked',
} as const;

/** Who sees the new session page's invitation to connect tools, and when. */
export const CONNECTORS_PROMPT_AUDIENCE = {
  /** On every new session. */
  Always: 'always',
  /** On the share of new sessions the `connectors_prompt` experiment sets. */
  Occasional: 'occasional',
} as const;

/** What puts an account in the always audience. */
export const CONNECTORS_PROMPT_REASON = {
  /** It has no connector connected and has never pressed the invitation. */
  NothingConnected: 'nothing_connected',
  /**
   * It is back from a break, and would be in the occasional audience
   * without one.
   */
  Comeback: 'comeback',
} as const;

/**
 * HTTP 403 `detail` from the connector availability gate. Other connector
 * 403s, such as an org OAuth app no manager configured, come from connectors
 * that are enabled.
 */
export const CONNECTOR_UNAVAILABLE_DETAIL = {
  /** The organization has not enabled the connector. */
  Connector: 'Connector is not available for this organization',
  /** The organization has no connectors. */
  Organization: 'Connectors are not available for this organization',
} as const;

export const CONNECTORS_API_ROUTES = {
  list: '/api/connectors/list',
  prompt: '/api/connectors/prompt',
  promptEvents: '/api/connectors/prompt/events',
  link: '/api/connectors/link',
  linkCallback: (state: string) =>
    `/api/connectors/link/callback/${encodeURIComponent(state)}`,
  toolsRevision: '/api/connectors/tools/revision',
  toolsList: '/api/connectors/tools/list',
  toolsCall: '/api/connectors/tools/call',
  disconnect: '/api/connectors/disconnect',
  suggest: '/api/connectors/suggest',
  adminCatalog: '/api/connectors/admin/catalog',
  adminSetConnector: '/api/connectors/admin/connectors',
  adminSetConnectorsBatch: '/api/connectors/admin/connectors/batch',
  adminConnectorOAuth: (connector: OrgManagedOAuthConnectorSlug) =>
    `/api/connectors/admin/${encodeURIComponent(connector)}/oauth`,
  adminConnectorTools: (connector: string) =>
    `/api/connectors/admin/${encodeURIComponent(connector)}/tools`,
  sharedSession: (sessionId: string) =>
    `/api/sessions/${encodeURIComponent(sessionId)}/shared/connectors`,
  serviceAccount: {
    list: (serviceAccountId: string) =>
      `/api/service-accounts/${encodeURIComponent(serviceAccountId)}/connectors/list`,
    link: (serviceAccountId: string) =>
      `/api/service-accounts/${encodeURIComponent(serviceAccountId)}/connectors/link`,
    disconnect: (serviceAccountId: string) =>
      `/api/service-accounts/${encodeURIComponent(serviceAccountId)}/connectors/disconnect`,
  },
} as const;

// Field length caps for the connector-suggestion form, shared by the client
// inputs and the request schema so the two cannot disagree.
export const SUGGEST_CONNECTOR_NAME_MAX_LENGTH = 100;
export const SUGGEST_CONNECTOR_URL_MAX_LENGTH = 500;
export const SUGGEST_CONNECTOR_USE_CASE_MAX_LENGTH = 1000;

/**
 * Bounds admin-supplied OAuth application fields. Matches the connector
 * service's own limits so oversized values fail validation here instead of as
 * an opaque upstream rejection.
 */
export const CONNECTOR_OAUTH_CLIENT_ID_MAX_LENGTH = 255;
export const CONNECTOR_OAUTH_CLIENT_SECRET_MAX_LENGTH = 255;
const DATABRICKS_CONNECTOR_SLUG = 'databricks';
const SERVICENOW_CONNECTOR_SLUG = 'servicenow';
const SALESFORCE_CONNECTOR_SLUG = 'salesforce';

/**
 * Connectors that members can only authorize through an OAuth app configured
 * by an organization manager. `oauthScopes` is requested during authorization,
 * so the admin's OAuth app must grant every listed scope.
 */
export const ORG_MANAGED_OAUTH_CONNECTORS = {
  [DATABRICKS_CONNECTOR_SLUG]: {
    name: 'Databricks',
    clientSecretRequired: true,
    oauthScopes: 'all-apis offline_access',
  },
  [SERVICENOW_CONNECTOR_SLUG]: {
    name: 'ServiceNow',
    // ServiceNow supports public OAuth clients, so the secret is optional.
    clientSecretRequired: false,
    oauthScopes: 'useraccount web_service_admin rest_api_access',
  },
  [SALESFORCE_CONNECTOR_SLUG]: {
    name: 'Salesforce',
    clientSecretRequired: true,
    // `refresh_token` keeps members connected after the access token expires.
    oauthScopes: 'api refresh_token',
  },
} as const satisfies Record<
  string,
  { name: string; clientSecretRequired: boolean; oauthScopes: string }
>;

export const ORG_MANAGED_OAUTH_CONNECTOR_SLUGS = [
  DATABRICKS_CONNECTOR_SLUG,
  SERVICENOW_CONNECTOR_SLUG,
  SALESFORCE_CONNECTOR_SLUG,
] as const satisfies readonly OrgManagedOAuthConnectorSlug[];

/**
 * Upper bound on connectors a single batch availability update may change.
 * Comfortably above the curated catalog's size so a "select all" fits in one
 * request, while still bounding the work a single call can queue upstream.
 */
export const MAX_ORG_CONNECTOR_BATCH_SIZE = 200;

/**
 * Upper bound on tool changes a single org tool-access update may carry. Well
 * above any one connector's tool count, while bounding the request body.
 */
export const MAX_ORG_CONNECTOR_TOOL_CHANGES = 500;

/**
 * Upper bound on the people a tool call's attribution may name. Far above
 * the people who take part in one turn of a shared or delegated session,
 * while bounding the receipts a single call makes the backend verify.
 */
export const MAX_TOOL_CALL_ATTRIBUTION = 16;

/**
 * Bounds the ids a tool call carries into the audit log: its session, the
 * message that opened its turn, and each person its attribution names. The
 * backend stores them as the client sent them, so an unbounded one could
 * grow the audit row past what the store accepts and leave the call with no
 * row. Far above the ids Factory issues.
 */
export const TOOL_CALL_ID_MAX_LENGTH = 256;

/**
 * Bounds a connector tool name, which the audit log stores for a call that
 * failed as well, whether or not a tool by that name exists.
 */
export const CONNECTOR_TOOL_NAME_MAX_LENGTH = 256;

/**
 * Bounds an attribution receipt, which the backend verifies for each person
 * a call names. A receipt signs three ids and an expiry, so one issued for
 * ids at {@link TOOL_CALL_ID_MAX_LENGTH} still fits.
 */
export const TOOL_CALL_RECEIPT_MAX_LENGTH = 2048;

/** How a person named in a tool call's attribution took part in it. */
export const TOOL_CALL_ATTRIBUTION_ROLE = {
  /** Wrote the user message that opened the turn. */
  Author: 'author',
  /** Steered the turn, or answered one of its questions, before the call. */
  Contributor: 'contributor',
  /** Approved this call's permission request. */
  Approver: 'approver',
} as const;

/**
 * Whether the backend vouches for a person a tool call is attributed to: a
 * valid attribution receipt it issued names them acting for the call's
 * principal, or only the client says so.
 */
export const TOOL_CALL_ATTRIBUTION_EVIDENCE = {
  Verified: 'verified',
  Asserted: 'asserted',
} as const;

/**
 * Checked-in snapshot of connector slugs supported by the shared Merge
 * catalog, including MCP-backed variants. Merge remains the runtime authority
 * for connector availability.
 */
export const DEFAULT_TOOL_PACK_CONNECTOR_SLUGS = [
  'airtable',
  'amazon_s3',
  'amplitude',
  'apollo',
  'asana',
  'ashby',
  'axiom',
  'axiom_co',
  'axiom_mcp_server',
  'bitly',
  'blackduck',
  'bugsnag',
  'buildkite',
  'calendly',
  'clay',
  'clickup',
  'cloudflare',
  'coda',
  'confluence',
  'contentful',
  'crowdstrike',
  'databricks',
  'datadog',
  'discord',
  'doordash',
  'dropbox',
  'dynamics365',
  'elasticsearch',
  'exa',
  'figma',
  'firecrawl',
  'fireflies',
  'github',
  'gitlab',
  'gmail',
  'gong',
  'google_bigquery',
  'google_calendar',
  'google_docs',
  'google_drive',
  'google_maps',
  'google_sheets',
  'google_slides',
  'grafana',
  'grafana_mcp',
  'granola',
  'greenhouse',
  'hex',
  'hubspot',
  'jira',
  'jira_service_management',
  'launchdarkly',
  'linear',
  'looker',
  'metabase',
  'microsoft_teams',
  'microsoft_teams_gcc',
  'mixpanel',
  'monday',
  'namespace',
  'neon',
  'notion',
  'onedrive',
  'onedrive_gcc',
  'onenote',
  'oracle_hcm',
  'oracle_sales_cloud',
  'oracle_scm',
  'okta',
  'oura',
  'outlook',
  'pagerduty',
  'paypal',
  'posthog',
  'power_bi',
  'pubmed',
  'pylon',
  'render',
  'rootly',
  'salesforce',
  'sap_s4hana',
  'sapsf',
  'sendgrid',
  'sentry',
  'serval',
  'servicenow',
  'sharepoint',
  'sharepoint_gcc',
  'shopify',
  'slack',
  'smartsheet',
  'snowflake',
  'socket',
  'sonarqube_cloud',
  'splunk',
  'spotify',
  'statsig',
  'statsig_mcp',
  'stripe',
  'supabase',
  'tavily',
  'teamwork',
  'trello',
  'vanta',
  'vercel',
  'whoop',
  'wiz',
  'wordpress',
  'workday',
  'x',
  'you_com',
  'zapier',
  'zendesk',
  'zendesk_sell',
  'zoom',
] as const;

/**
 * Catalog slugs that already-shipped clients do not know. Those clients parse
 * `personaSettings.personaConnectors` with a closed enum, so persisting one of
 * these there would make them reject the whole managed-settings response.
 * Keep a slug here until every supported client version tolerates it.
 */
export const PERSONA_UNSUPPORTED_CONNECTOR_SLUGS = [
  'blackduck',
  'bugsnag',
  'buildkite',
  'crowdstrike',
  'discord',
  'elasticsearch',
  'google_bigquery',
  'grafana_mcp',
  'launchdarkly',
  'mixpanel',
  'namespace',
  'neon',
  'power_bi',
  'sap_s4hana',
  'sapsf',
  'serval',
  'smartsheet',
  'socket',
  'sonarqube_cloud',
  'splunk',
  'tavily',
  'vanta',
  'wiz',
  'you_com',
  'zapier',
] as const satisfies readonly DefaultToolPackConnectorSlug[];

const PERSONA_UNSUPPORTED_CONNECTOR_SLUG_SET: ReadonlySet<string> = new Set(
  PERSONA_UNSUPPORTED_CONNECTOR_SLUGS
);

const [firstCatalogSlug] = DEFAULT_TOOL_PACK_CONNECTOR_SLUGS;

/**
 * Catalog slugs that may be saved as persona defaults. The tuple type requires
 * the first catalog slug to remain persona-supported.
 */
export const PERSONA_CONNECTOR_SLUGS: [
  PersonaConnectorSlug,
  ...PersonaConnectorSlug[],
] = [
  firstCatalogSlug,
  ...DEFAULT_TOOL_PACK_CONNECTOR_SLUGS.filter(
    (slug): slug is PersonaConnectorSlug =>
      slug !== firstCatalogSlug &&
      !PERSONA_UNSUPPORTED_CONNECTOR_SLUG_SET.has(slug)
  ),
];
