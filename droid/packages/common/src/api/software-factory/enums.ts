// Canonical Software Factory store data-model enums (workstreams, signals,
// changes, activities, events, and prototype org-chart goals), shared by the
// org-scoped store API contract, the daemon protocol schemas, and the
// `@factory/software-factory-db` client.

export enum SoftwareFactoryWorkstreamState {
  Draft = 'draft',
  Active = 'active',
  Paused = 'paused',
  Archived = 'archived',
}

/**
 * Why the platform paused a workstream. A `paused` workstream without a
 * reason was paused by a user.
 */
export enum SoftwareFactoryWorkstreamPausedReason {
  /** The computer hosting the workstream ran out of disk space. */
  ComputerDiskFull = 'computer_disk_full',
}

/** Coarse creation stages reported by the creation skill; each implies the one before it finished. */
export enum SoftwareFactoryCreationStage {
  Building = 'building',
  Intake = 'intake',
  Triage = 'triage',
  Worker = 'worker',
  Review = 'review',
  Activation = 'activation',
}

/** Ordered creation milestones, including setup that has no diagram node. */
export enum SoftwareFactoryCreationStep {
  Integrations = 'integrations',
  Intake = 'intake',
  Signals = 'signals',
  Triage = 'triage',
  Changes = 'changes',
  Worker = 'worker',
  Implementation = 'implementation',
  Steward = 'steward',
  Dashboard = 'dashboard',
  Specification = 'specification',
  Autonomy = 'autonomy',
  Activation = 'activation',
}

/** Reported creation status, never an authorization to execute work. */
export enum SoftwareFactoryCreationStatus {
  Building = 'building',
  Running = 'running',
  AwaitingConfirmation = 'awaiting_confirmation',
  Complete = 'complete',
  Error = 'error',
}

/** Optional checkpoint outcome, not an execution or approval permission. */
export enum SoftwareFactoryCreationOutcome {
  SavedDraft = 'saved_draft',
  Interrupted = 'interrupted',
  Blocked = 'blocked',
}

/** Server-side steps counted by `software_factory_creation_funnel_count`. */
export enum SoftwareFactoryCreationFunnelMilestone {
  DraftSaved = 'draft_saved',
  LaunchRequested = 'launch_requested',
  Checkpoint = 'checkpoint',
  DraftAbandoned = 'draft_abandoned',
}

/** Display states derived from checkpoints, canonical state, and live activity. */
export enum SoftwareFactoryCreationDisplayState {
  Running = 'running',
  Queued = 'queued',
  Input = 'input',
  Review = 'review',
  StepDone = 'step_done',
  Ready = 'ready',
  Draft = 'draft',
  Paused = 'paused',
  Interrupted = 'interrupted',
  Blocked = 'blocked',
  Error = 'error',
  Unknown = 'unknown',
  Idle = 'idle',
  Active = 'active',
  Archived = 'archived',
}

export enum SoftwareFactorySignalStatus {
  New = 'new',
  Triaged = 'triaged',
  Duplicate = 'duplicate',
  Ignored = 'ignored',
}

/**
 * What triage said an attached signal tells its change. A repeat reports the
 * same problem again and starts nothing; an addition tells the change
 * something its linked signals do not, so the change's current owner acts on
 * it. A signal linked without one is a repeat.
 */
export enum SoftwareFactorySignalEvidenceKind {
  Repeat = 'repeat',
  Adds = 'adds',
}

export enum SoftwareFactoryChangeStatus {
  Pending = 'pending',
  InProgress = 'in_progress',
  InReview = 'in_review',
  Implemented = 'implemented',
  Completed = 'completed',
  Failed = 'failed',
  Skipped = 'skipped',
  Canceled = 'canceled',
  Declined = 'declined',
}

/**
 * Why a change reached a terminal state. `status` alone cannot tell a merged
 * pull request from one closed unmerged (both are sweep-driven), or a
 * duplicate from a change retired as no longer needed.
 */
export enum SoftwareFactoryChangeCloseReason {
  /** Its pull request merged. */
  Merged = 'merged',
  /** Its pull request was closed without merging. */
  PrClosed = 'pr_closed',
  /** A reviewer declined the proposal. */
  Declined = 'declined',
  /** Retired as no longer needed. */
  Retired = 'retired',
  /** Retired because another change already covers it. */
  Duplicate = 'duplicate',
  /** Replaced by the smaller changes it was split into. */
  Split = 'split',
  /** The worker gave up on its run and canceled the change. */
  WorkerCanceled = 'worker_canceled',
}

export enum SoftwareFactoryActivityKind {
  ChangeReview = 'change_review',
  Investigation = 'investigation',
  Implementation = 'implementation',
  Steward = 'steward',
}

export enum SoftwareFactoryActivityStatus {
  Pending = 'pending',
  InProgress = 'in_progress',
  Completed = 'completed',
  Failed = 'failed',
  Canceled = 'canceled',
}

/**
 * What a completed steward pass did to its pull request. The steward sweep
 * uses the latest outcome together with the PR fingerprint to decide whether
 * another pass can accomplish anything.
 */
export enum SoftwareFactoryStewardOutcome {
  /** Pushed a fix (CI, review feedback, or merge conflict). */
  Fixed = 'fixed',
  /** Reran a flaky check without changing the branch. */
  Rerun = 'rerun',
  /** Answered or resolved review comments without pushing. */
  Replied = 'replied',
  /** Everything a steward controls is green; only a human gate remains. */
  NoActionHumanGate = 'no_action_human_gate',
  /** Something red remains that no headless agent can fix. */
  NoActionBlocked = 'no_action_blocked',
}

/**
 * What a steward pass was enqueued to do, recorded by whoever enqueues it so
 * a running pass can be described before it reports an outcome.
 */
export enum SoftwareFactoryStewardIntent {
  /** Required checks are failing. */
  FixCi = 'fix_ci',
  /** Review comments or unresolved threads need an answer, or changes were requested. */
  AddressComments = 'address_comments',
  /** The branch conflicts with its base. */
  ResolveConflicts = 'resolve_conflicts',
  /**
   * A person asked for a revision to the pull request, or triage attached new
   * evidence to its change (such a pass has a parent activity).
   */
  Revise = 'revise',
}

export enum SoftwareFactoryReviewStatus {
  Awaiting = 'awaiting',
  Approved = 'approved',
  Declined = 'declined',
  Commented = 'commented',
}

export enum SoftwareFactoryReviewDecision {
  Approved = 'approved',
  Declined = 'declined',
  Commented = 'commented',
}

export enum SoftwareFactoryEventSeverity {
  Info = 'info',
  Warning = 'warning',
  Error = 'error',
}

/** How a `memory-read` showed a note: listed in the index, or pulled whole. */
export enum SoftwareFactoryMemoryReadKind {
  Index = 'index',
  Pull = 'pull',
}

export enum SoftwareFactoryWorkstreamStage {
  Intake = 'intake',
  Triage = 'triage',
  Worker = 'worker',
  Health = 'health',
  System = 'system',
}

/**
 * @deprecated State vocabulary of the legacy pull-request-titles
 * compatibility route; new code uses `PullRequestState` from
 * `@factory/common/api/pull-requests`.
 */
export enum SoftwareFactoryPullRequestState {
  Open = 'open',
  Closed = 'closed',
  Merged = 'merged',
}

export enum SoftwareFactoryGoalStatus {
  Active = 'active',
  Achieved = 'achieved',
  Paused = 'paused',
  Archived = 'archived',
}

export enum SoftwareFactoryScopeLevel {
  Team = 'team',
  Workstream = 'workstream',
}

/** Bucket width of a labels trend series: days for short windows, weeks for 90d. */
export enum SoftwareFactoryLabelsBucketSize {
  Day = 'day',
  Week = 'week',
}

/**
 * Machine-readable failure codes carried on store batch error responses as a
 * `[code] operation <index>: ...` prefix on the error detail. Clients map
 * them back to domain errors using the failed operation's context.
 */
export enum SoftwareFactoryStoreOpErrorCode {
  RequireFailed = 'require_failed',
  Conflict = 'conflict',
  BadRequest = 'bad_request',
}
