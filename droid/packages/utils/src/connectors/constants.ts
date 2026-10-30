/**
 * Opening words of the auth-required result the connector call path produces
 * (see `formatAuthRequired` in the CLI). Display surfaces match on it to
 * collapse the result into a single "connect this app" line, so the producer
 * and every parser share this one constant instead of drifting copies.
 */
export const CONNECTOR_AUTH_REQUIRED_PREFIX = 'Authentication required';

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
  clickup: 'ClickUp',
  github: 'GitHub',
  gitlab: 'GitLab',
  googlecalendar: 'Google Calendar',
  googledocs: 'Google Docs',
  googledrive: 'Google Drive',
  googlemaps: 'Google Maps',
  googlesheets: 'Google Sheets',
  googleslides: 'Google Slides',
  hubspot: 'HubSpot',
  microsoftteams: 'Microsoft Teams',
  onedrive: 'OneDrive',
  onenote: 'OneNote',
  pagerduty: 'PagerDuty',
  posthog: 'PostHog',
  sendgrid: 'SendGrid',
  servicenow: 'ServiceNow',
  sharepoint: 'SharePoint',
  youcom: 'You.com',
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
