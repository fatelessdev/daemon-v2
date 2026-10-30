import type {
  DefaultToolPackConnectorSlug,
  OrgManagedOAuthConnectorSlug,
  PersonaConnectorSlug,
} from './types';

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

export const CONNECTORS_API_ROUTES = {
  list: '/api/connectors/list',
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
  'calendly',
  'clay',
  'clickup',
  'cloudflare',
  'coda',
  'confluence',
  'contentful',
  'databricks',
  'datadog',
  'doordash',
  'dropbox',
  'dynamics365',
  'exa',
  'figma',
  'firecrawl',
  'fireflies',
  'github',
  'gitlab',
  'gmail',
  'gong',
  'google_calendar',
  'google_docs',
  'google_drive',
  'google_maps',
  'google_sheets',
  'google_slides',
  'grafana',
  'granola',
  'greenhouse',
  'hex',
  'hubspot',
  'jira',
  'jira_service_management',
  'linear',
  'looker',
  'metabase',
  'microsoft_teams',
  'microsoft_teams_gcc',
  'mixpanel',
  'monday',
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
  'pubmed',
  'pylon',
  'render',
  'rootly',
  'salesforce',
  'sendgrid',
  'sentry',
  'servicenow',
  'sharepoint',
  'sharepoint_gcc',
  'shopify',
  'slack',
  'snowflake',
  'spotify',
  'statsig',
  'statsig_mcp',
  'stripe',
  'supabase',
  'tavily',
  'teamwork',
  'trello',
  'vercel',
  'whoop',
  'wordpress',
  'workday',
  'x',
  'you_com',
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
  'mixpanel',
  'tavily',
  'you_com',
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
