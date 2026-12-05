import type { ConnectorRecordUrlTemplate } from './types';

/**
 * Wait assumed for a connector 429 that names none: every Factory connector
 * limit is a fixed 60-second window, so a full window is the upper bound.
 */
export const CONNECTOR_RATE_LIMIT_DEFAULT_SECONDS = 60;

/** Longest wait a client honors, so a bogus Retry-After cannot stall it for long. */
export const CONNECTOR_RATE_LIMIT_MAX_SECONDS = 120;

/**
 * Opening words of the auth-required result the connector call path produces
 * (see `formatAuthRequired` in the CLI). Display surfaces match on it to
 * collapse the result into a single "connect this app" line, so the producer
 * and every parser share this one constant instead of drifting copies.
 */
export const CONNECTOR_AUTH_REQUIRED_PREFIX = 'Authentication required';

/**
 * Opening words of the model's notice for a rate-limited connector request, as
 * a stored result carries it. Display surfaces match on it to tell a brief
 * rate limit apart from a failed call.
 */
export const CONNECTOR_RATE_LIMITED_PREFIX = 'Connector rate limited:';

/**
 * The notice a live rate-limited `ConnectApp` call shows the user, under the
 * error envelope. The CLI writes it in English whatever the session language,
 * so every surface that streams the call live can recognize it.
 */
export const CONNECT_APP_RATE_LIMITED_USER_NOTICE =
  'Connectors are briefly rate limited, try again shortly';

/**
 * Opening words of the FetchUrl error produced when a page answers with a
 * sign-in wall instead of its content. Written and read only through
 * `formatSignInRequiredHeadline` and `parseSignInRequiredResult`.
 */
export const SIGN_IN_REQUIRED_RESULT_PREFIX = 'Sign-in required';

/**
 * Label of the line, directly under the sign-in headline, that carries the
 * connect link FetchUrl minted for the missing connector.
 */
export const SIGN_IN_CONNECT_LINK_LABEL =
  'Connect link (already shown to the user)';

/**
 * Redirect a `ConnectApp` call gets when the tool is not available in the
 * session (the connectors gateway turned off mid-transcript). It is returned
 * as an ordinary result rather than an error, so display surfaces need this
 * exact text to tell it apart from a successful connect.
 */
export const CONNECT_APP_RETIRED_MESSAGE =
  'ConnectApp is not available in this session. Use the ConnectorSearch tool instead: action "list_tools" shows connected apps and connectable ones, and calling a tool that requires authentication returns a connect link to share with the user.';

/**
 * Slugs whose human-readable name is not recoverable by word capitalization.
 * Keys are normalized (lowercase, no separators), so models that drop the
 * underscore ("googlesheets") still get the proper name.
 */
export const CONNECTOR_DISPLAY_NAMES: Record<string, string> = {
  amazons3: 'Amazon S3',
  blackduck: 'Black Duck',
  clickup: 'ClickUp',
  crowdstrike: 'CrowdStrike',
  github: 'GitHub',
  gitlab: 'GitLab',
  googlecalendar: 'Google Calendar',
  googledocs: 'Google Docs',
  googlebigquery: 'Google BigQuery',
  googledrive: 'Google Drive',
  googlemaps: 'Google Maps',
  googlesheets: 'Google Sheets',
  googleslides: 'Google Slides',
  grafanamcp: 'Grafana MCP',
  hubspot: 'HubSpot',
  hubspotmcp: 'HubSpot MCP',
  launchdarkly: 'LaunchDarkly',
  microsoftteams: 'Microsoft Teams',
  onedrive: 'OneDrive',
  onenote: 'OneNote',
  pagerduty: 'PagerDuty',
  posthog: 'PostHog',
  powerbi: 'Microsoft Power BI',
  saps4hana: 'SAP S/4HANA Cloud',
  sapsf: 'SAP SuccessFactors',
  sendgrid: 'SendGrid',
  servicenow: 'ServiceNow',
  sharepoint: 'SharePoint',
  sonarqubecloud: 'SonarQube Cloud',
  youcom: 'You.com',
};

/**
 * Hosted apps a connector can read, by where their pages live. Order
 * matters: the first matching rule wins, so path-specific rules precede the
 * host-wide rule for the same host.
 */
export const CONNECTOR_URL_RULES: ReadonlyArray<{
  slug: string;
  domains: readonly string[];
  pathPrefix?: string;
}> = [
  { slug: 'confluence', domains: ['atlassian.net'], pathPrefix: '/wiki' },
  { slug: 'jira', domains: ['atlassian.net'] },
  {
    slug: 'google_docs',
    domains: ['docs.google.com'],
    pathPrefix: '/document',
  },
  {
    slug: 'google_sheets',
    domains: ['docs.google.com'],
    pathPrefix: '/spreadsheets',
  },
  {
    slug: 'google_slides',
    domains: ['docs.google.com'],
    pathPrefix: '/presentation',
  },
  { slug: 'google_drive', domains: ['drive.google.com', 'docs.google.com'] },
  { slug: 'notion', domains: ['notion.so', 'notion.site', 'notion.com'] },
  { slug: 'linear', domains: ['linear.app'] },
  { slug: 'slack', domains: ['slack.com'] },
  { slug: 'sharepoint', domains: ['sharepoint.com'] },
  { slug: 'onedrive', domains: ['onedrive.live.com', '1drv.ms'] },
  { slug: 'figma', domains: ['figma.com'] },
  { slug: 'salesforce', domains: ['salesforce.com', 'force.com'] },
];

// A Slack message's `ts`, unlike a file's whole-second `timestamp`.
const SLACK_MESSAGE_TS_PATTERN = /^\d+\.\d+$/;

/**
 * The connected apps whose records the session's artifacts list, keyed by
 * connector slug, with the hosts their record pages live on (each host with
 * its subdomains). An app is listed once its answers were checked live on a
 * real account, since each app answers in its own shape. A link in an app's
 * answer counts as its record only on one of these hosts, so content an
 * answer carries cannot pass a page elsewhere off as the app's record.
 */
export const CONNECTOR_RECORD_HOSTS: Readonly<
  Record<string, readonly string[]>
> = {
  sentry: ['sentry.io'],
  slack: ['slack.com'],
  vercel: ['vercel.com'],
};

/**
 * Where each connected app's records live when its answers name a record by
 * its parts alone, keyed by connector slug. A field stands in for its value
 * with everything but letters, digits, `-`, and `_` dropped, which keeps a
 * value from reshaping the URL and turns a Slack message's `ts`
 * (`1735689600.123456`) into its permalink's `p1735689600123456`. A
 * template applies only when the record, or the call's input, has every
 * field it names.
 */
export const CONNECTOR_RECORD_URL_TEMPLATES: Readonly<
  Record<string, ConnectorRecordUrlTemplate>
> = {
  // An event names its issue by `groupID`, and the call names the
  // organization whose host the issue lives on.
  sentry: {
    url: 'https://{organization_slug}.sentry.io/issues/{groupID}',
  },
  // A posted, updated, or deleted message comes back as its `channel` and
  // `ts`, a thread read names its message by them, and a reaction read or
  // change by `channel` and `timestamp`. Without the workspace host, the
  // link opens in the workspace the viewer is signed in to.
  slack: {
    url: 'https://slack.com/archives/{channel}/p{ts|timestamp}',
    titleFields: ['message.text', 'text'],
    fieldPatterns: {
      ts: SLACK_MESSAGE_TS_PATTERN,
      timestamp: SLACK_MESSAGE_TS_PATTERN,
    },
  },
};

/**
 * The host a connected app's records are identified under when every
 * workspace is a subdomain of it, keyed by connector slug. A record on
 * `acme.slack.com` is the record its URL template links to on `slack.com`,
 * since a Slack permalink names the same message in any workspace. An app
 * whose tenants keep separate records stays out, even with a template.
 */
export const CONNECTOR_RECORD_IDENTITY_HOSTS: Readonly<Record<string, string>> =
  {
    slack: 'slack.com',
  };

/**
 * Lowercase signals that a connector call failed because the app is not
 * connected or its credentials expired. The connectors provider owns the
 * wording of these payloads (`reauth_required` and friends are passed through
 * verbatim), so token matching is the only signal available to display
 * surfaces, which use it to offer a connect line instead of a raw error dump.
 */
export const CONNECTOR_NEEDS_CONNECTION_SIGNALS: readonly string[] = [
  'reauth_required',
  'must be connected before this tool can run',
  'credentials are missing or invalid',
];
