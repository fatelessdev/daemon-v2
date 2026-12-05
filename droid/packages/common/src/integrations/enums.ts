/**
 * Enums and mappings for integration types and categories
 */

export enum IntegrationType {
  GITHUB = 'github',
  GITHUB_ES = 'github-es',
  GITLAB = 'gitlab',
  GITLAB_SH = 'gitlab-sh',
  SLACK = 'slack',
  /**
   * Delegation-only for now: has an org integration doc (tenant binding)
   * and `integrationUserIds` entries, but no OAuth connect flow, settings
   * tile, or check/disconnect handler yet — those ship with the
   * admin-consent flow. The literal is persisted as the Firestore doc id
   * under `organizations/{orgId}/integrations` and as the
   * `integrationUserIds` key; renaming it orphans that data.
   */
  MICROSOFT_TEAMS = 'microsoft-teams',
  /**
   * Delegation-only for now, like MICROSOFT_TEAMS: persisted as the org
   * integration doc id and the `integrationUserIds` key; renaming it
   * orphans that data.
   */
  GOOGLE_CHAT = 'google-chat',
  /**
   * A phone linked to one person in Prem Postgres, shared by every texting
   * delegation (iMessage today). No OAuth flow or session-list entry.
   */
  PHONE = 'phone',
  LINEAR = 'linear',
  JIRA = 'jira',
  CONFLUENCE = 'confluence',
  GOOGLE_DOCS = 'google-doc',
  NOTION = 'notion',
  FIGMA = 'figma',
  WEB_PAGE = 'web-page',
  SENTRY = 'sentry',
  PAGERDUTY = 'pagerduty',
  GITHUB_PERSONAL = 'github-personal',
  GITLAB_PERSONAL = 'gitlab-personal',
  /**
   * A member's own grant on the org's GitLab Self-Hosted instance. Uses the
   * org `GITLAB_SH` OAuth application and redirect URI.
   */
  GITLAB_SH_PERSONAL = 'gitlab-sh-personal',
  BITBUCKET = 'bitbucket',
  BITBUCKET_DC = 'bitbucket-dc',
  BITBUCKET_PERSONAL = 'bitbucket-personal',
  AZURE_DEVOPS = 'azure-devops',
  AZURE_DEVOPS_SERVER = 'azure-devops-server',
  AZURE_DEVOPS_PERSONAL = 'azure-devops-personal',
  /**
   * A ChatGPT account whose plan backs custom models, not a context source.
   * The literal is persisted as the integration doc id; renaming it
   * orphans that data.
   */
  CHATGPT = 'chatgpt',
  /**
   * An OpenRouter account whose credits back custom models. The literal is
   * persisted as the integration doc id; renaming it orphans that data.
   */
  OPENROUTER = 'openrouter',
  /**
   * A GitHub account whose Copilot plan backs custom models. The literal is
   * persisted as the integration doc id; renaming it orphans that data.
   */
  GITHUB_COPILOT = 'github-copilot',
  /**
   * A Vercel account whose AI Gateway credits back custom models. The literal
   * is persisted as the integration doc id; renaming it orphans that data.
   */
  VERCEL_AI_GATEWAY = 'vercel-ai-gateway',
}

export enum IntegrationMode {
  ORG = 'org',
  USER = 'user',
}

/**
 * GitHub App installation account type. A GitHub App can be installed on a
 * GitHub organization or on an individual user account; this distinguishes the
 * two so org-scoped features never treat a personal install like an org. Values
 * match GitHub's `account.type` field.
 */
export enum GitHubAccountType {
  ORGANIZATION = 'Organization',
  USER = 'User',
}

/** Why an organization's GitHub account policy refuses an installation. */
export enum GithubAccountPolicyViolation {
  /** The installation's account is not on the allowed list. */
  AccountNotAllowed = 'account_not_allowed',
  /** The installation is on a personal account and only organizations are allowed. */
  PersonalAccount = 'personal_account',
}

/**
 * Result of the one-popup GitHub connect flow, carried from the OAuth callback
 * back to the initiating UI. The personal (user-to-server) authorization has
 * succeeded for every value; they differ only in the org App installation.
 */
export enum GitHubConnectOutcome {
  /** The organization has a GitHub App installation. */
  Connected = 'connected',
  /** GitHub sent the installation to a GitHub organization owner for approval. */
  InstallRequested = 'install-requested',
  /** No installation exists and the user cannot install for the organization. */
  OrgInstallRequired = 'org-install-required',
}

/**
 * The loading step an integration connect URL is on. AppLoading takes these
 * as its `stage` directly; each value keys the copy that names the step.
 */
export enum IntegrationFlowLoadingStage {
  GitHubPreparing = 'githubPreparing',
  IntegrationStarting = 'integrationStarting',
  IntegrationFinishing = 'integrationFinishing',
  Returning = 'returning',
  GitHubConnected = 'githubConnected',
  GitHubInstallRequested = 'githubInstallRequested',
  GitHubOrgInstallRequired = 'githubOrgInstallRequired',
  GitHubRepositoriesUpdated = 'githubRepositoriesUpdated',
  OpeningDesktop = 'openingDesktop',
}
