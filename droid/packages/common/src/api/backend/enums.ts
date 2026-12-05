/** First-party linked-billing browser protocol, not Anthropic API operations. */
export enum LinkedBillingBrowserAction {
  Inspect = 'inspect',
  Confirm = 'confirm',
  Cancel = 'cancel',
}

/** Factory UI return outcomes, never proof of a saved or billable connection. */
export enum AnthropicLinkedBillingReturnOutcome {
  Complete = 'complete',
  Cancelled = 'cancelled',
  Failed = 'failed',
  Expired = 'expired',
}

/** Why a fork kept none of its source's "triggered by" automations. */
export enum ForkTriggeredByDropReason {
  /** The source is someone else's, and chain edges join one owner's automations. */
  OtherOwner = 'other_owner',
  /** The fork's run target cannot be started by a chain. */
  RunTarget = 'run_target',
}

/** Stable operation identifiers shared by CLI and daemon callers. */
export enum BackendRoute {
  HostedEmbeddings = 'hosted-embeddings',
  AnthropicMessages = 'anthropic-messages',
  OpenAIResponses = 'openai-responses',
  OpenAIResponsesWebSocket = 'openai-responses-websocket',
  OpenAIChatCompletions = 'openai-chat-completions',
  OpenAIImageGenerations = 'openai-image-generations',
  OpenAIImageEdits = 'openai-image-edits',
  GeminiGenerate = 'gemini-generate',
  CustomModelUsage = 'custom-model-usage',
  ModelProviderCredential = 'model-provider-credential',
  ConnectedModelProviders = 'connected-model-providers',
  McpCatalog = 'mcp-catalog',
  McpOAuthVaultToken = 'mcp-oauth-vault-token',
  UserMcpServersList = 'user-mcp-servers-list',
  CreateSession = 'create-session',
  ListSessions = 'list-sessions',
  ListArchivedSessions = 'list-archived-sessions',
  GetSession = 'get-session',
  ArchiveSession = 'archive-session',
  UnarchiveSession = 'unarchive-session',
  ListSessionMessages = 'list-session-messages',
  ListComputerSessionMessages = 'list-computer-session-messages',
  ListComputerSessions = 'list-computer-sessions',
  UpdateDroidStatus = 'update-droid-status',
  UpdateTitle = 'update-title',
  UpdateSettings = 'update-settings',
  UpdateMissionMetadata = 'update-mission-metadata',
  UpdateArtifacts = 'update-artifacts',
  UpdatePullRequestLinks = 'update-pull-request-links',
  UpdatePrivacy = 'update-privacy',
  CreateMessage = 'create-message',
  SearchSessions = 'search-sessions',
  CloudSyncBatch = 'cloud-sync-batch',
  GetPinnedSessions = 'get-pinned-sessions',
  PinSession = 'pin-session',
  UnpinSession = 'unpin-session',
  LocalSignals = 'local-signals',
  ListReadinessReports = 'list-readiness-reports',
  UploadReadinessReport = 'upload-readiness-report',
  ListReadinessCriteria = 'list-readiness-criteria',
  RemoteDelegationEvent = 'remote-delegation-event',
  RecordOnboardingEvent = 'record-onboarding-event',
  PrAutofixSubscriptions = 'pr-autofix-subscriptions',
  GetPrAutofixMission = 'get-pr-autofix-mission',
  UpdatePrAutofixMission = 'update-pr-autofix-mission',
  GetPrAutofixBranchPullRequests = 'get-pr-autofix-branch-pull-requests',
  PrAutofixWriteSubscriptions = 'pr-autofix-write-subscriptions',
  ListSandboxEnvironments = 'list-sandbox-environments',
  GetSandboxEnvironment = 'get-sandbox-environment',
  ListAutomations = 'list-automations',
  CreateAutomation = 'create-automation',
  GetAutomation = 'get-automation',
  UpdateAutomation = 'update-automation',
  DeleteAutomation = 'delete-automation',
  RunAutomation = 'run-automation',
  RotateAutomationWebhook = 'rotate-automation-webhook',
  ListAutomationWebhookDeliveries = 'list-automation-webhook-deliveries',
  ListAutomationRuns = 'list-automation-runs',
  UpdateAutomationRunOutcome = 'update-automation-run-outcome',
  ListSharedAutomations = 'list-shared-automations',
  ListAutomationMemory = 'list-automation-memory',
  GetAutomationMemoryFile = 'get-automation-memory-file',
  EditAutomationMemory = 'edit-automation-memory',
  ListAutomationSkills = 'list-automation-skills',
  GetAutomationSkillFile = 'get-automation-skill-file',
  EditAutomationSkill = 'edit-automation-skill',
  ListComputers = 'list-computers',
  CreateComputer = 'create-computer',
  GetComputer = 'get-computer',
  GetComputerByName = 'get-computer-by-name',
  UpdateComputer = 'update-computer',
  DeleteComputer = 'delete-computer',
  ListComputerProviders = 'list-computer-providers',
  RestartComputer = 'restart-computer',
  ListServiceAccountComputers = 'list-service-account-computers',
  ListRunAsServiceAccounts = 'list-run-as-service-accounts',
  RefreshComputer = 'refresh-computer',
  RecordComputerActivity = 'record-computer-activity',
  DaemonHeartbeat = 'daemon-heartbeat',
  CheckCustomModelUsage = 'check-custom-model-usage',
  GetLocalSignals = 'get-local-signals',
  SendInboxMessage = 'send-inbox-message',
  NotifyAgentMentions = 'notify-agent-mentions',
  SetSessionWatch = 'set-session-watch',
  ReadWorkstreamInstructions = 'read-workstream-instructions',
}

export enum CheckEmailStatus {
  New = 'new',
  AlreadyMember = 'already_member',
  AlreadyInvited = 'already_invited',
  NotRootMember = 'not_root_member',
}

export enum BulkInviteStatus {
  Invited = 'invited',
  Added = 'added',
  AlreadyMember = 'already_member',
  AlreadyInvited = 'already_invited',
  Error = 'error',
}

/** Why one provider failed a repository sync, safe to show to managers. */
export enum ScmRepositorySyncFailureReason {
  /** The stored connection is incomplete or has no usable token. */
  ReconnectRequired = 'reconnect_required',
  /** The provider rejected the connection's token (HTTP 401). */
  TokenRejected = 'token_rejected',
  /** The token is valid but lacks access (HTTP 403). */
  AccessDenied = 'access_denied',
  RateLimited = 'rate_limited',
  /** The instance could not be reached or returned a server error. */
  InstanceUnreachable = 'instance_unreachable',
  TimeLimitReached = 'time_limit_reached',
  /** The connection was replaced while the sync ran. */
  Reconnected = 'reconnected',
  Unknown = 'unknown',
}

export enum UpdateSessionMissionSyncMode {
  Live = 'live',
  Backfill = 'backfill',
}

/**
 * Why a connected model provider account can run no model now, although it
 * still lists them. Clients keep its models and show the warning.
 */
export enum ModelProviderAccountIssue {
  /** The provider refuses every request from the account or team: blocked, unverified, or out of funds or quota. */
  Unavailable = 'unavailable',
  /** The key's spending limit or a budget that applies to it is spent. */
  OutOfCredit = 'out-of-credit',
}

export enum BackendTargetType {
  Global = 'global',
  Prem = 'prem',
}

/** Hosted-browser capability level returned by `/api/app/auth/me`. */
export enum HostedWebAccessMode {
  Full = 'full',
  AccountOnly = 'account_only',
}

/** Which repositories of its account a GitHub App installation can access. */
export enum GitHubRepositorySelection {
  All = 'all',
  Selected = 'selected',
}

/** Account-policy reasons that can restrict hosted-browser execution. */
export enum HostedWebAccessReason {
  NoOrganization = 'no_organization',
  NonEnterprise = 'non_enterprise',
}

/** Which release versions a download-plan query may request. */
export enum BinaryReleaseVersionAdmission {
  /** The grammar Global's download-plan route has always accepted. */
  Hosted = 'hosted',
  /** Customer mirrors admit only versions the updater can parse. */
  ApprovedRelease = 'approved-release',
}
