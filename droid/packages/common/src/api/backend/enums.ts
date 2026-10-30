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
  CreateSession = 'create-session',
  ListSessions = 'list-sessions',
  ListArchivedSessions = 'list-archived-sessions',
  GetSession = 'get-session',
  ArchiveSession = 'archive-session',
  UnarchiveSession = 'unarchive-session',
  ListSessionMessages = 'list-session-messages',
  UpdateDroidStatus = 'update-droid-status',
  UpdateTitle = 'update-title',
  UpdateSettings = 'update-settings',
  UpdateMissionMetadata = 'update-mission-metadata',
  UpdateArtifacts = 'update-artifacts',
  UpdatePrivacy = 'update-privacy',
  CreateMessage = 'create-message',
  SearchSessions = 'search-sessions',
  CloudSyncBatch = 'cloud-sync-batch',
  GetPinnedSessions = 'get-pinned-sessions',
  PinSession = 'pin-session',
  UnpinSession = 'unpin-session',
  LocalSignals = 'local-signals',
  RemoteDelegationEvent = 'remote-delegation-event',
  RecordOnboardingEvent = 'record-onboarding-event',
  PrAutofixSubscriptions = 'pr-autofix-subscriptions',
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
  ListComputers = 'list-computers',
  CreateComputer = 'create-computer',
  GetComputer = 'get-computer',
  GetComputerByName = 'get-computer-by-name',
  UpdateComputer = 'update-computer',
  DeleteComputer = 'delete-computer',
  ListComputerProviders = 'list-computer-providers',
  RestartComputer = 'restart-computer',
  ListServiceAccountComputers = 'list-service-account-computers',
  RefreshComputer = 'refresh-computer',
  DaemonHeartbeat = 'daemon-heartbeat',
  CheckCustomModelUsage = 'check-custom-model-usage',
  GetLocalSignals = 'get-local-signals',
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
