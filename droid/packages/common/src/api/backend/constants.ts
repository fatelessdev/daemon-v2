/** Public presentation only; OAuth secrets and exchange remain on the API host. */
export const ANTHROPIC_LINKED_BILLING_UI_PATH = '/linked-billing';

/** Longest model provider team (a Vercel team slug or ID) the backend stores. */
export const MODEL_PROVIDER_TEAM_MAX_LENGTH = 100;

/** Vercel team slugs and IDs; also keeps the value safe to send as a header. */
export const MODEL_PROVIDER_TEAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Longest model provider team display name the backend stores. */
export const MODEL_PROVIDER_TEAM_NAME_MAX_LENGTH = 256;

/** Endpoint for storing a Bitbucket Data Center OAuth application. */
export const BITBUCKET_DATA_CENTER_SETUP_ENDPOINT =
  '/api/integrations/scm/bitbucket-dc/setup';

/** Endpoint for storing an organization Azure DevOps Server PAT. */
export const AZURE_DEVOPS_SERVER_SETUP_ENDPOINT =
  '/api/integrations/scm/azure-devops-server/setup';

/**
 * The most GitHub accounts an account policy allows by id. A saved policy
 * stays within it, so every save can send its whole allowed list back.
 */
export const GITHUB_ACCOUNT_POLICY_MAX_ALLOWED_ACCOUNTS = 100;

/** The most GitHub logins one account policy update adds. */
export const GITHUB_ACCOUNT_POLICY_MAX_ADDED_LOGINS = 10;

/** Most Slack message links one preview request may name. */
export const SLACK_MESSAGE_PREVIEWS_MAX_URLS = 25;

/** Longest Slack message link a preview request may name. */
export const SLACK_MESSAGE_PREVIEW_URL_MAX_LENGTH = 2_048;
