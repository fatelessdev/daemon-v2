import {
  ByokProviderType,
  CustomModelCredentialSource,
} from '@factory/droid-sdk-core/protocol/settings';

import { IntegrationType } from './enums';
import { FactoryFeatureFlags } from '../feature-flags/constants';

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

/** Bitbucket Cloud web origin; Cloud OAuth applications must use exactly this domain. */
export const BITBUCKET_CLOUD_ORIGIN = 'https://bitbucket.org';

/** Base URL for the Bitbucket Cloud v2 REST API. */
export const BITBUCKET_CLOUD_API_BASE = 'https://api.bitbucket.org/2.0';

/**
 * GitHub's recommended installation-token pattern plus other token prefixes.
 * https://github.blog/changelog/2026-05-15-github-app-installation-tokens-per-request-override-header/#how-to-prepare
 */
export const GITHUB_TOKEN_PATTERN =
  '(?:ghs_[A-Za-z0-9\\.\\-_]{36,}|(?:gh[opru]|github_pat)_[\\dA-Za-z_]{36})';

/** Query parameter carrying a GitHubConnectOutcome back to the app. */
export const GITHUB_CONNECT_OUTCOME_PARAM = 'githubConnect';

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

/** Query parameter carrying the desktop deep link to the hand-off page. */
export const DESKTOP_HANDOFF_TARGET_PARAM = 'to';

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
  },
  [IntegrationType.OPENROUTER]: {
    integration: IntegrationType.OPENROUTER,
    credentialSource: CustomModelCredentialSource.OpenRouterAccount,
    providerType: ByokProviderType.OpenRouterAccount,
    featureFlag: FactoryFeatureFlags.OpenRouterAccountLinking,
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
