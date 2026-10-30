export enum GitProtocol {
  HTTPS = 'https',
  SSH = 'ssh',
}

/** Component authority is independent of whether a plugin is enabled. */
export enum PluginComponentAccess {
  Portable = 'portable',
  Full = 'full',
}

/** Cloud installation cannot create a local private-component grant. */
export enum PluginInstallOrigin {
  Local = 'local',
  CloudSync = 'cloud-sync',
}

/**
 * Why a plugin or marketplace operation failed, as a bounded metric label.
 *
 * Not `classifyGitErrorMessage` or `GitFailureCategory`, which phrase advice for
 * the user and fall through to raw git output carrying URLs, org names and
 * paths. This set also splits `RemoteRejected`, which folds org-policy denials,
 * SSO and missing repos into one member.
 */
export enum PluginFailureReason {
  AlreadyRegistered = 'already-registered',
  AuthDenied = 'auth-denied',
  Filesystem = 'filesystem',
  GitMissing = 'git-missing',
  ManifestInvalid = 'manifest-invalid',
  MarketplaceNotFound = 'marketplace-not-found',
  Network = 'network',
  NoProjectDirectory = 'no-project-directory',
  OrgPolicyDenied = 'org-policy-denied',
  PluginNotFound = 'plugin-not-found',
  ProjectPolicyDenied = 'project-policy-denied',
  ProvisionedMarketplace = 'provisioned-marketplace',
  RepoNotFound = 'repo-not-found',
  ScopeUnsupported = 'scope-unsupported',
  SettingsUnavailable = 'settings-unavailable',
  SourceMismatch = 'source-mismatch',
  Timeout = 'timeout',
  Unknown = 'unknown',
}
