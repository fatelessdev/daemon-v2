import {
  ByokProviderType,
  CustomModelCredentialSource,
} from '@factory/droid-sdk-core/protocol/settings';

import { FactoryFeatureFlags } from '../feature-flags/constants';
import { IntegrationType } from './enums';

import type {
  ModelProviderConnection,
  ModelProviderIntegrationType,
} from './types';

/**
 * The latest-model alias a person who can run models only through a connected
 * provider plan starts on. Only providers that can back the Free plan have one.
 */
export const MODEL_PROVIDER_DEFAULT_MODEL_ALIASES = {
  [IntegrationType.CHATGPT]: 'openai-latest-balanced',
} as const satisfies Partial<Record<ModelProviderIntegrationType, string>>;

/**
 * Fallback display name used when a GitHub App installation's account login
 * can't be read. Covers both organization and user-account installs, hence
 * "account" rather than "organization".
 */
export const FALLBACK_INSTALLATION_NAME = 'unnamed account';

/** Bitbucket Cloud web origin; Cloud OAuth applications must use exactly this domain. */
export const BITBUCKET_CLOUD_ORIGIN = 'https://bitbucket.org';

/** Base URL for the Bitbucket Cloud v2 REST API. */
export const BITBUCKET_CLOUD_API_BASE = 'https://api.bitbucket.org/2.0';

/**
 * Bitbucket Cloud OAuth consumer permissions Factory needs. Cloud grants what
 * the consumer allows instead of requested scopes, so the consumer must allow
 * these, named as Bitbucket's consumer form labels them. Computers push with
 * the member's token, which needs repository write; pull request write lets
 * Droid open pull requests with the same credential.
 */
export const BITBUCKET_CLOUD_CONSUMER_PERMISSIONS: readonly string[] = [
  'Account: Read',
  'Workspace membership: Read',
  'Repositories: Write',
  'Pull requests: Write',
];

/** Scopes Factory's GitLab.com app requests for an organization connection. */
export const GITLAB_OAUTH_SCOPE =
  'api read_api read_user read_repository write_repository read_registry write_registry read_observability write_observability';

/**
 * Scopes Factory's GitLab.com app requests for a personal connection: the
 * organization scopes without registry access or `write_observability`,
 * plus the OpenID `profile` and `email` scopes that identify the user.
 */
export const GITLAB_PERSONAL_OAUTH_SCOPE =
  'api read_api read_user read_repository write_repository read_observability profile email';

/**
 * Azure DevOps Services delegated access (the Entra `user_impersonation`
 * permission on Azure DevOps) plus refresh tokens.
 */
export const AZURE_DEVOPS_OAUTH_SCOPE =
  '499b84ac-1321-427f-aa17-267ca6975798/.default offline_access';

/**
 * GitHub's recommended installation-token pattern plus other token prefixes.
 * https://github.blog/changelog/2026-05-15-github-app-installation-tokens-per-request-override-header/#how-to-prepare
 */
export const GITHUB_TOKEN_PATTERN =
  '(?:ghs_[A-Za-z0-9\\.\\-_]{36,}|(?:gh[opru]|github_pat)_[\\dA-Za-z_]{36})';

/** Query parameter carrying a GitHubConnectOutcome back to the app. */
export const GITHUB_CONNECT_OUTCOME_PARAM = 'githubConnect';

/**
 * Query parameter of a Factory Private hand-off deep link carrying the sealed
 * provider callback the signed-in desktop app must finish.
 */
export const SCM_OAUTH_CALLBACK_TICKET_PARAM = 'ticket';

/**
 * Set to '1' on the close page when GitHub's repository picker sent the user
 * back after a change to the App's repository access.
 */
export const GITHUB_REPOSITORIES_UPDATED_PARAM = 'githubRepositoriesUpdated';

/**
 * Web page that opens a desktop deep link after an integration flow that
 * started in the desktop app, so the browser tab says what happens next.
 */
export const DESKTOP_HANDOFF_PATH = '/integrations/handoff';

/**
 * Where a desktop integration flow returns when it names no route. Installed
 * desktop builds older than the route that keeps `oauth=1` on
 * `/settings/integrations` refresh connections only on `/settings`.
 */
export const DESKTOP_INTEGRATION_RETURN_PATH = '/settings';

/**
 * Settings-page query a completed Microsoft Teams connection returns with,
 * which opens the Teams installation interstitial.
 */
export const MICROSOFT_TEAMS_CONNECTED_QUERY =
  'integration=microsoft-teams&status=connected';

/** Query parameter carrying the desktop deep link to the hand-off page. */
export const DESKTOP_HANDOFF_TARGET_PARAM = 'to';

/** Start-page query parameter carrying the port of the client's loopback relay. */
export const OAUTH_LOOPBACK_REDIRECT_PORT_PARAM = 'loopbackRedirectPort';

/** Start-page query parameter carrying the desktop install's agent host ID. */
export const OAUTH_AGENT_HOST_ID_PARAM = 'agentHostId';

/** Organization-scoped SCM integrations supported by repository discovery. */
export const ORG_SCM_INTEGRATION_TYPES = [
  IntegrationType.GITHUB,
  IntegrationType.GITHUB_ES,
  IntegrationType.GITLAB,
  IntegrationType.GITLAB_SH,
  IntegrationType.BITBUCKET,
  IntegrationType.BITBUCKET_DC,
  IntegrationType.AZURE_DEVOPS,
  IntegrationType.AZURE_DEVOPS_SERVER,
] as const;

/**
 * Org SCM integrations whose single org-level OAuth grant gives human members
 * repository access for templates without a personal credential.
 */
export const ORG_CREDENTIAL_TEMPLATE_INTEGRATION_TYPES = [
  IntegrationType.GITLAB_SH,
  IntegrationType.BITBUCKET_DC,
] as const;

/** User-scoped SCM integrations used for personal repository credentials. */
export const USER_SCM_INTEGRATION_TYPES = [
  IntegrationType.GITHUB_PERSONAL,
  IntegrationType.GITLAB_PERSONAL,
  IntegrationType.GITLAB_SH_PERSONAL,
  IntegrationType.BITBUCKET_PERSONAL,
  IntegrationType.AZURE_DEVOPS_PERSONAL,
] as const;

/** Every integration whose status failure should use the SCM reconnect UX. */
export const SCM_INTEGRATION_TYPES = [
  ...ORG_SCM_INTEGRATION_TYPES,
  ...USER_SCM_INTEGRATION_TYPES,
] as const;

export const IntegrationTitles: Record<IntegrationType, string> = {
  [IntegrationType.GITHUB]: 'GitHub',
  [IntegrationType.GITHUB_ES]: 'GitHub Enterprise',
  [IntegrationType.GITHUB_PERSONAL]: 'GitHub',
  [IntegrationType.GITLAB]: 'GitLab',
  [IntegrationType.GITLAB_SH]: 'GitLab Self-Hosted',
  [IntegrationType.GITLAB_PERSONAL]: 'GitLab',
  [IntegrationType.GITLAB_SH_PERSONAL]: 'GitLab Self-Hosted',
  [IntegrationType.BITBUCKET]: 'Bitbucket',
  [IntegrationType.BITBUCKET_DC]: 'Bitbucket Data Center',
  [IntegrationType.BITBUCKET_PERSONAL]: 'Bitbucket',
  [IntegrationType.AZURE_DEVOPS]: 'Azure DevOps',
  [IntegrationType.AZURE_DEVOPS_SERVER]: 'Azure DevOps Server',
  [IntegrationType.AZURE_DEVOPS_PERSONAL]: 'Azure DevOps',
  [IntegrationType.SLACK]: 'Slack',
  [IntegrationType.MICROSOFT_TEAMS]: 'Microsoft Teams',
  [IntegrationType.GOOGLE_CHAT]: 'Google Chat',
  [IntegrationType.PHONE]: 'Phone',
  [IntegrationType.LINEAR]: 'Linear',
  [IntegrationType.JIRA]: 'Jira',
  [IntegrationType.CONFLUENCE]: 'Confluence',
  [IntegrationType.GOOGLE_DOCS]: 'Google Docs',
  [IntegrationType.WEB_PAGE]: 'Web Page',
  [IntegrationType.NOTION]: 'Notion',
  [IntegrationType.FIGMA]: 'Figma',
  [IntegrationType.SENTRY]: 'Sentry',
  [IntegrationType.PAGERDUTY]: 'PagerDuty',
  [IntegrationType.CHATGPT]: 'ChatGPT',
  [IntegrationType.OPENROUTER]: 'OpenRouter',
  [IntegrationType.GITHUB_COPILOT]: 'GitHub Copilot',
  [IntegrationType.VERCEL_AI_GATEWAY]: 'Vercel AI Gateway',
};

/**
 * Every model provider account a person can connect, in display order. Adding
 * a provider here makes clients lease its credential, sync its settings entry,
 * and offer its sign-in while its `featureFlag` is on.
 */
export const MODEL_PROVIDER_CONNECTIONS = {
  [IntegrationType.CHATGPT]: {
    integration: IntegrationType.CHATGPT,
    credentialSource: CustomModelCredentialSource.ChatGptPlan,
    providerType: ByokProviderType.ChatGpt,
    featureFlag: FactoryFeatureFlags.ChatGptPlanLinking,
    // OpenAI's dynamic client registration accepts only this loopback path;
    // only the port may vary.
    loopbackCallbackPath: '/auth/callback',
  },
  [IntegrationType.OPENROUTER]: {
    integration: IntegrationType.OPENROUTER,
    credentialSource: CustomModelCredentialSource.OpenRouterAccount,
    providerType: ByokProviderType.OpenRouterAccount,
    featureFlag: FactoryFeatureFlags.OpenRouterAccountLinking,
  },
  [IntegrationType.GITHUB_COPILOT]: {
    integration: IntegrationType.GITHUB_COPILOT,
    credentialSource: CustomModelCredentialSource.GitHubCopilotPlan,
    providerType: ByokProviderType.GitHubCopilot,
    featureFlag: FactoryFeatureFlags.GitHubCopilotAccountLinking,
  },
  [IntegrationType.VERCEL_AI_GATEWAY]: {
    integration: IntegrationType.VERCEL_AI_GATEWAY,
    credentialSource: CustomModelCredentialSource.VercelAiGatewayAccount,
    providerType: ByokProviderType.VercelAiGatewayAccount,
    featureFlag: FactoryFeatureFlags.VercelAiGatewayAccountLinking,
    // Sign in with Vercel tokens span every team the person belongs to, so
    // the AI Gateway answers 401 unless a request names the team to bill.
    teamScoped: true,
  },
} as const satisfies Readonly<
  Record<ModelProviderIntegrationType, ModelProviderConnection>
>;

export const MODEL_PROVIDER_INTEGRATION_TYPES: readonly ModelProviderIntegrationType[] =
  Object.values(MODEL_PROVIDER_CONNECTIONS).map(
    ({ integration }) => integration
  );

/**
 * `metadata.errorType` of the 409 a model provider lease or sign-in answers
 * when the stored grant is dead; clients prompt the user to reconnect.
 */
export const MODEL_PROVIDER_REAUTHORIZATION_REQUIRED_ERROR_TYPE =
  'model_provider_reauthorization_required';

/**
 * `metadata.errorType` of the 404 a model provider lease answers when the
 * organization cannot use the provider (rollout off, or an enterprise
 * organization), as opposed to a person who has not connected it.
 */
export const MODEL_PROVIDER_UNAVAILABLE_ERROR_TYPE =
  'model_provider_unavailable';

export const USER_LEVEL_INTEGRATIONS: IntegrationType[] = [
  IntegrationType.GITHUB_PERSONAL,
  IntegrationType.GITLAB_PERSONAL,
  IntegrationType.GITLAB_SH_PERSONAL,
  IntegrationType.BITBUCKET_PERSONAL,
  IntegrationType.AZURE_DEVOPS_PERSONAL,
  IntegrationType.NOTION,
  IntegrationType.FIGMA,
  IntegrationType.GOOGLE_DOCS,
  ...MODEL_PROVIDER_INTEGRATION_TYPES,
];
