/**
 * Determines whether the Factory control plane authoritatively gates and bills
 * a Prem deployment's provider usage.
 */
export enum PremDeploymentMode {
  /** Factory operates Prem and bills its provider usage through Orb. */
  FactoryHosted = 'factory-hosted',
  /** A customer operates Prem with customer-owned provider credentials. */
  CustomerHosted = 'customer-hosted',
}

/** Why cloud session search stopped before exhausting its scope. */
export enum CloudSessionSearchCoverageReason {
  BackfillPending = 'backfill_pending',
  ScanBudget = 'scan_budget',
  UnsupportedMode = 'unsupported_mode',
  SourceUnavailable = 'source_unavailable',
  ContentTruncated = 'content_truncated',
}

/** Whether the optional search-by-meaning arm was authorized. */
export enum CloudSessionSemanticSearchStatus {
  Ok = 'ok',
  Denied = 'denied',
}

/** User authentication provider selected by a Prem deployment at startup. */
export enum PremUserAuthProvider {
  /** Existing Factory control-plane authentication. */
  GlobalBackend = 'global-backend',
  /** Customer identity provider federated through Prem. */
  Oidc = 'oidc',
}

/** Operations in the Prem native authentication protocol. */
export enum PremAuthEndpoint {
  Config = 'config',
  Exchange = 'exchange',
  Logout = 'logout',
  Refresh = 'refresh',
  Whoami = 'whoami',
}

/** Internal managed-settings routes served by a Prem deployment. */
export enum PremManagedSettingsPath {
  Current = '/api/internal/managed-settings',
  History = '/api/internal/managed-settings/history',
  Member = '/api/internal/member-managed-settings',
}

/** Credits configuration and manager-only usage served by Prem. */
export enum PremCreditsPath {
  Config = '/api/external/credits/config',
  UsageEvents = '/api/internal/billing/usage/credits',
  UsageEventsOptions = '/api/internal/billing/usage/credits/options',
}

/** Internal user-preferences routes served by a Prem deployment. */
export enum PremUserPreferencesPath {
  Current = '/api/internal/user-preferences',
}

/** Internal saved session sidebar view routes served by a Prem deployment. */
export enum PremSessionSidebarViewsPath {
  Collection = '/api/internal/session-sidebar-views',
}

/**
 * Internal session sidebar customization routes served by a Prem deployment:
 * the layout at `/layout`, custom sections at `/sections`, and section
 * membership at `/members/:sessionId`.
 */
export enum PremSessionSidebarCustomizationPath {
  Collection = '/api/internal/session-sidebar-customization',
}

/** Internal Experiment Ledger routes served by a Prem deployment. */
export enum PremExperimentsPath {
  Collection = '/api/internal/experiments',
  Search = '/api/internal/experiments/search',
}

/**
 * Terminal states of a Prem provider call that produce no token-usage report.
 *
 * The on-prem backend reports the raw facts rather than a classified reason so
 * the global backend can run them through the same `ChatOutcomeRecorder`
 * classification the in-process proxy uses. Adding a reason here instead would
 * fork that logic across two services.
 */
export enum LLMProxyOutcomeKind {
  /** Provider answered with a non-2xx status. */
  UpstreamError = 'upstream-error',
  /** The provider call threw before a response was received. */
  ProviderException = 'provider-exception',
  /** The provider emitted an SSE `error` event mid-stream. */
  StreamError = 'stream-error',
  /** The call completed but carried no prompt tokens. */
  MissingUsage = 'missing-usage',
}

/** Operation kinds accepted by the Cloud Sync session batch endpoint. */
export enum CloudSyncBatchOperationType {
  Create = 'create',
  AppendMessages = 'appendMessages',
  UpdateSettings = 'updateSettings',
  UpdateTitle = 'updateTitle',
  UpdateDroidStatus = 'updateDroidStatus',
  UpdateArtifacts = 'updateArtifacts',
  UpdateMissionMetadata = 'updateMissionMetadata',
  /** Content-free session record; the only session write applied while sync is off. */
  RegisterMetadata = 'registerMetadata',
}

/**
 * Per-operation outcome of a Cloud Sync session batch. Readers map values
 * they do not know to `Error`, so new outcomes can be added server-side.
 */
export enum CloudSyncBatchOperationStatus {
  Applied = 'applied',
  /** The write was already persisted; replays of an idempotent create or append. */
  AlreadyApplied = 'already_applied',
  Invalid = 'invalid',
  /** The server does not know this operation type; a newer client sent it. */
  Unsupported = 'unsupported',
  Forbidden = 'forbidden',
  NotFound = 'not_found',
  Conflict = 'conflict',
  TooLarge = 'too_large',
  Error = 'error',
}

/** Machine-readable detail for batch outcomes whose status alone is ambiguous. */
export enum CloudSyncBatchErrorCode {
  InvalidOperation = 'invalid_operation',
  UnsupportedOperation = 'unsupported_operation',
  SessionSyncDisabled = 'session_sync_disabled',
  MessageTooLarge = 'message_too_large',
  /**
   * A content write found only the record registered while cloud sync was
   * off. Unlike a session that is absent or deleted, the owner's full create
   * replaces it, so the client may recreate the session.
   */
  MetadataOnlySession = 'metadata_only_session',
}

/** `code` in the body of a Private error response. */
export enum PremErrorCode {
  /** 403: the organization turned the personal integration off. */
  UserIntegrationDisabled = 'user_integration_disabled',
}

/** Per-integration route segments of the customer-hosted Bitbucket API. */
export enum PremBitbucketAction {
  Setup = 'setup',
  Authorize = 'authorize',
  Check = 'check',
  Disconnect = 'disconnect',
  Repositories = 'repositories',
  Sync = 'sync',
  /** Redeems the callback page's ticket for a personal or organization connection. */
  Complete = 'complete',
}

/** Customer-authenticated usage and limit administration. */
export enum PremUsageLimitsPath {
  Current = '/api/organization/usage-limits',
  Global = '/api/organization/usage-limits/global',
}
