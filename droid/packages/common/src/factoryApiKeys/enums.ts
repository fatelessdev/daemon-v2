/** Immutable org key role requested when a human creates a key in Settings. */
export enum OrgKeyRole {
  Standard = 'standard',
  ComplianceExport = 'complianceExport',
  SessionMetadata = 'sessionMetadata',
}

/**
 * A grant chosen when an org key role's key is minted and never changed.
 * Only roles whose registry entry declares the permission accept it.
 */
export enum OrgKeyRolePermission {
  Read = 'read',
  Respond = 'respond',
  Approve = 'approve',
  UsersRead = 'usersRead',
}

/** Origin of a Factory API key, recorded so we can attribute every key. */
export enum FactoryApiKeySource {
  /** Created by a user via the dashboard or public API. Shown in key lists. */
  User = 'user',
  /** User-created, organization-bound read-only session export authority. */
  ComplianceExport = 'complianceExport',
  /** Organization-bound metadata role; future grants are not implemented. */
  SessionMetadata = 'sessionMetadata',
  /** Minted for an ephemeral sandbox session. */
  SandboxSession = 'sandboxSession',
  /** Restricted repair authority; older verifiers must reject this source. */
  EnvironmentRepair = 'environmentRepair',
  /** Minted for a Droid Computer daemon connection. */
  Computer = 'computer',
  /** Minted for a Slack delegation / AskUser round-trip. */
  SlackDelegation = 'slackDelegation',
  /** Minted for a Linear webhook delegation. */
  LinearDelegation = 'linearDelegation',
  /** Minted for a Jira Forge delegation. */
  JiraDelegation = 'jiraDelegation',
  /** Minted for a Microsoft Teams delegation. */
  MicrosoftTeamsDelegation = 'microsoftTeamsDelegation',
  /** Minted for a Google Chat delegation. */
  GoogleChatDelegation = 'googleChatDelegation',
  /** Minted for an iMessage delegation. */
  IMessageDelegation = 'imessageDelegation',
  /** Minted for one verifier run; human owners are capped to the user role. */
  VerifierRun = 'verifierRun',
  /** Minted for one hosted bug attribution run; its usage bills the org. */
  BugAttributionRun = 'bugAttributionRun',
  /**
   * Minted for one hosted bug attribution backfill run. Factory pays for its
   * usage, which is recorded at zero; the org's usage limits still admit it.
   */
  BugAttributionBackfillRun = 'bugAttributionBackfillRun',
  /**
   * Backfilled onto a pre-existing platform-minted key whose precise source
   * predates this field. Not used by any live mint path.
   */
  Legacy = 'legacy',
}

/**
 * `detail` of Factory's 401 for an API key that no retry makes valid: gone,
 * expired, a wrong secret, or a principal that is missing or not active.
 * Clients stop retrying on these, so renaming one changes the wire contract.
 */
export enum FactoryApiKeyRejectionDetail {
  NotFoundOrDeleted = 'Api key not found or deleted',
  Expired = 'Api key has expired',
  InvalidSecret = 'Invalid api key secret',
  UserProfileNotFound = 'User profile not found for api key',
  UserNotActive = 'User is not active',
  ServicePrincipalNotActive = 'Service account principal is not active',
}
