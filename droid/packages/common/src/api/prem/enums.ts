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
  /** The organization's search index is being rebuilt; results are partial until it finishes. */
  Rebuilding = 'rebuilding',
  /** The organization keeps session content outside this server, so this server does not search it. */
  DisabledForOrg = 'disabled_for_org',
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
  UsageEventsAggregateOptions = '/api/internal/billing/usage/credits/aggregate/options',
}

/** Shared-cap app routes and the public v0 administration entrypoint. */
export enum SharedUsageLimitsPath {
  Self = '/api/organization/shared-usage-limits/self',
  SelfDollars = '/api/organization/shared-usage-limits/self/dollars',
  /** Kept off `/principals` so it cannot be read as a principal ID. */
  Dollars = '/api/organization/shared-usage-limits/dollars',
  Admission = '/api/organization/shared-usage-limits/admission',
  Principals = '/api/organization/shared-usage-limits/principals',
  Principal = '/api/organization/shared-usage-limits/principals/:principalId',
  PrincipalConfig = '/api/organization/shared-usage-limits/principals/:principalId/config',
  PrincipalDollars = '/api/organization/shared-usage-limits/principals/:principalId/dollars',
  PrincipalConfigDollars = '/api/organization/shared-usage-limits/principals/:principalId/config/dollars',
  V0Principals = '/api/v0/organization/usage/limits/shared',
}

/** Workstream FSC limit routes served by Prem. */
export enum WorkstreamBudgetPath {
  Budget = '/api/workstreams/:workstreamId/budget',
}

/** Whether a workstream may still spend: `reached` refuses model calls. */
export enum WorkstreamBudgetState {
  Active = 'active',
  Reached = 'reached',
}

/** How often a workstream's FSC limit starts over. `total` never resets. */
export enum WorkstreamLimitPeriod {
  Month = 'month',
  Week = 'week',
  Total = 'total',
}

/** Internal user-preferences routes served by a Prem deployment. */
export enum PremUserPreferencesPath {
  Current = '/api/internal/user-preferences',
}

/** Internal saved session sidebar view routes served by a Prem deployment. */
export enum PremSessionSidebarViewsPath {
  Collection = '/api/internal/session-sidebar-views',
}

/** Internal saved Code Review view routes served by a Prem deployment. */
export enum PremCodeReviewViewsPath {
  Collection = '/api/internal/code-review-views',
}

/**
 * Internal session sidebar customization routes served by a Prem deployment:
 * the layout at `/layout`, custom sections at `/sections`, and section
 * membership at `/members/:sessionId`.
 */
export enum PremSessionSidebarCustomizationPath {
  Collection = '/api/internal/session-sidebar-customization',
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
  /**
   * The pull request links among a session's artifacts, applied while sync is
   * off too unless the organization's storage policy refuses them.
   */
  UpdatePullRequestLinks = 'updatePullRequestLinks',
  UpdateMissionMetadata = 'updateMissionMetadata',
  /**
   * The session's full message reaction list, replacing the stored one.
   * Batch-only: it has no single-operation route.
   */
  UpdateMessageReactions = 'updateMessageReactions',
  /** Content-free session record, applied while sync is off. */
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
  /**
   * A fenced state write the session had moved past; it changed nothing.
   * Only a writer that sends fences receives it.
   */
  Superseded = 'superseded',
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
  /**
   * 404 from the send-message route: the session was never synced to this
   * deployment or was deleted. A deployment without the route answers 404
   * with no code, which a client reads as the feature being unavailable.
   */
  InboxMessageSessionUnknown = 'inbox_message_session_unknown',
  /**
   * 404 from the Agent Hub session read: no readable session of the
   * organization has that ID. A deployment without the route answers 404 with
   * no code, which Global reads as the read being unavailable.
   */
  AgentHubSessionNotFound = 'agent_hub_session_not_found',
  /**
   * 404 from Factory-hosted Prem: Prem does not hold the organization's
   * records for this route yet. Unlike a missing record, the same request
   * succeeds on Factory's global API.
   */
  NotServedByPrem = 'not_served_by_prem',
  /**
   * 503: the request ran out of its time budget; sent with Retry-After 1. The
   * audit listing answers its own code instead.
   */
  RequestDeadlineExceeded = 'request_deadline_exceeded',
}

/** Customer-authenticated usage and limit administration. */
export enum PremUsageLimitsPath {
  Current = '/api/organization/usage-limits',
  Global = '/api/organization/usage-limits/global',
  /** Factory-hosted only; dollar caps are not offered to customer-hosted Prem. */
  DollarSpend = '/api/billing/spend',
}

/** Backend cron routes prem-eu schedules for the EU backend. */
export enum EuBackendCronJob {
  GcUnlistedComputers = 'gc-unlisted-computers',
  ReconcileResourceCleanup = 'reconcile-resource-cleanup',
  ReconcileOpenComputeComputers = 'reconcile-opencompute-computers',
  RefreshOpenComputeBuildWarming = 'refresh-opencompute-build-warming',
  ReconcileSandboxEnvironmentRefreshes = 'reconcile-sandbox-environment-refreshes',
  ReconcileDelegationCapacity = 'reconcile-delegation-capacity',
  ArchiveIdleCodeChannels = 'archive-idle-code-channels',
  BugAttributionScheduler = 'bug-attribution-scheduler',
}
