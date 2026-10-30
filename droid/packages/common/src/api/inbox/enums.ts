/**
 * Highest parent an inbox item belongs to. Parent scopes are internal rollup
 * metadata used for deduplication, authorization, routing, and reconciliation;
 * the API and UI present a flat queue of items.
 */
export enum InboxScopeType {
  Session = 'session',
  Mission = 'mission',
  Workstream = 'workstream',
  RemoteDelegation = 'remote_delegation',
}

/** Internal scope rollup buckets; derived from the scope's children. */
export enum InboxBucket {
  NeedsAction = 'needs_action',
  Updates = 'updates',
}

/**
 * Which flat-queue filter an item appears under. Derived from `state` and
 * `attentionClass` at write time so list and count queries filter on one
 * indexed field. `hidden` items (snoozed, archived) are excluded from every
 * list mode and from the badge.
 */
export enum InboxItemQueue {
  NeedsAction = 'needs_action',
  Updates = 'updates',
  Hidden = 'hidden',
}

/**
 * Server-defined list query shapes; arbitrary filter combinations are not
 * supported. `NeedsAction` and `All` select by queue; `Unread` selects the
 * unread items from both listed queues, so an unread question appears under
 * both `NeedsAction` and `Unread` and stays under `NeedsAction` after it is
 * read until it resolves.
 */
export enum InboxQueryMode {
  NeedsAction = 'needs_action',
  Unread = 'unread',
  All = 'all',
}

/**
 * Typed prefix every item title starts with: `<label>: <subject>`. Only the
 * labels the projected event families use are listed; the remaining ADR
 * labels (Connection needed, Automation failed, Usage warning, New reply)
 * join this enum with their producers.
 */
export enum InboxTitleLabel {
  ResponseNeeded = 'Response needed',
  ApprovalNeeded = 'Approval needed',
  InputNeeded = 'Input needed',
  AgentTurnComplete = 'Agent turn complete',
  MissionComplete = 'Mission complete',
  ReviewNeeded = 'Review needed',
  ChangeFailed = 'Change failed',
  WorkstreamError = 'Workstream error',
}

/**
 * Label of the item's primary action, chosen from the resolved destination.
 * These are navigation handoffs only; no label may imply a source mutation.
 */
export enum InboxPrimaryActionLabel {
  OpenSession = 'Open session',
  OpenMission = 'Open Mission',
  ViewResults = 'View results',
  OpenReview = 'Open review',
  OpenPullRequest = 'Open pull request',
  OpenChange = 'Open change',
  OpenWorkstream = 'Open workstream',
}

/** Authoritative domain that produced the item. */
export enum InboxSourceDomain {
  Session = 'session',
  Mission = 'mission',
  SoftwareFactory = 'software_factory',
  Automation = 'automation',
  Usage = 'usage',
  RemoteDelegation = 'remote_delegation',
}

/**
 * Concrete event family the item represents. The Software Factory families
 * mirror the workstream review gates (a proposed change, its specification,
 * the open pull request its implementation produced), a change whose worker
 * run failed, and an error the workstream recorded that is about no single
 * change (a triage run failing, a worker recovery, or an intake run failing on
 * a workstream older than template v12).
 */
export enum InboxItemType {
  AskUser = 'ask_user',
  Permission = 'permission',
  SessionCompleted = 'session_completed',
  MissionAttention = 'mission_attention',
  MissionCompleted = 'mission_completed',
  ChangeReview = 'change_review',
  SpecificationReview = 'specification_review',
  PullRequestReview = 'pull_request_review',
  ChangeFailed = 'change_failed',
  WorkstreamError = 'workstream_error',
}

export enum InboxAttentionClass {
  ActionRequired = 'action_required',
  Informational = 'informational',
}

export enum InboxPriority {
  Urgent = 'urgent',
  High = 'high',
  Normal = 'normal',
  Low = 'low',
}

/** Disposition of an item; independent from read state. */
export enum InboxItemState {
  Active = 'active',
  Snoozed = 'snoozed',
  Resolved = 'resolved',
  Archived = 'archived',
}

export enum InboxScopeState {
  Active = 'active',
  Archived = 'archived',
}

/** Why an actionable item stopped being actionable. Never carries the answer. */
export enum InboxResolutionReason {
  Answered = 'answered',
  Cancelled = 'cancelled',
  Expired = 'expired',
  Superseded = 'superseded',
  SourceTerminated = 'source_terminated',
  Reconciled = 'reconciled',
  Unauthorized = 'unauthorized',
}

/** Whether the owning source was verified live when the item was last projected. */
export enum InboxSourceFreshness {
  Live = 'live',
  LastKnown = 'last_known',
}

/** Client hint for how to open the item; never an execution instruction. */
export enum InboxPreferredSurface {
  Auto = 'auto',
  App = 'app',
  Cli = 'cli',
  Terminal = 'terminal',
}

/** Per-item recipient-state mutations exposed as REST sub-paths. */
export enum InboxItemAction {
  Read = 'read',
  Unread = 'unread',
  Archive = 'archive',
  Restore = 'restore',
  Snooze = 'snooze',
}

export enum MissionGeneration {
  V1 = 'v1',
  V2 = 'v2',
}

/** Structured V1 pause reasons that map to user-remediable attention. */
export enum MissionPauseReason {
  UserPaused = 'user_paused',
  UsageExhausted = 'usage_exhausted',
  AuthBlocked = 'auth_blocked',
  WorkerRetriesExhausted = 'worker_retries_exhausted',
  ScopeGrowth = 'scope_growth',
  Other = 'other',
}

export enum MissionAttentionState {
  AwaitingInput = 'awaiting_input',
  Paused = 'paused',
  Completed = 'completed',
}

// ---------------------------------------------------------------------------
// Daemon -> backend attention event lane
// ---------------------------------------------------------------------------

/** Lifecycle transition kinds accepted by the attention-events endpoint. */
export enum AttentionEventKind {
  AttentionRequested = 'attention_requested',
  AttentionResolved = 'attention_resolved',
  AttentionExpired = 'attention_expired',
  SourceTerminated = 'source_terminated',
}

/** Which producer family a request belongs to; combined with `requestId` it identifies a child item. */
export enum AttentionRequestKind {
  AskUser = 'ask_user',
  Permission = 'permission',
  SessionCompletion = 'session_completion',
  MissionAttention = 'mission_attention',
  MissionCompletion = 'mission_completion',
}

/** Outcome category of a resolution; carries no answer, prompt, or tool payload. */
export enum AttentionResolutionOutcome {
  Answered = 'answered',
  Cancelled = 'cancelled',
  TimedOut = 'timed_out',
  Superseded = 'superseded',
  SessionTerminated = 'session_terminated',
  Reconciled = 'reconciled',
}

export enum AttentionEventRejectionReason {
  InvalidSchema = 'invalid_schema',
  SessionMismatch = 'session_mismatch',
  Unauthorized = 'unauthorized',
  StaleRevision = 'stale_revision',
  RecipientDisabled = 'recipient_disabled',
  Internal = 'internal',
}
