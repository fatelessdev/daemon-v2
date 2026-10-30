// The store data-model enums are canonically defined in
// `@factory/common/api/software-factory` (shared with the API contract and
// daemon protocol schemas); import them from there.

export enum SoftwareFactoryStoreErrorCode {
  WorkstreamNotFound = 'workstream_not_found',
  SignalNotFound = 'signal_not_found',
  SignalAttachmentNotFound = 'signal_attachment_not_found',
  ChangeNotFound = 'change_not_found',
  ActivityNotFound = 'activity_not_found',
  EventNotFound = 'event_not_found',
  GoalNotFound = 'goal_not_found',
  TeamNotFound = 'team_not_found',
  TeamCycleDetected = 'team_cycle_detected',
  InvalidSlug = 'invalid_slug',
  InvalidStateTransition = 'invalid_state_transition',
  StaleStatus = 'stale_status',
  ReviewNotPending = 'review_not_pending',
  WorkstreamNotActive = 'workstream_not_active',
  CreationScopeMismatch = 'creation_scope_mismatch',
  InvalidCreationProgress = 'invalid_creation_progress',
  StaleCreationProgress = 'stale_creation_progress',
  UnexpectedEnumValue = 'unexpected_enum_value',
  /** A steward pass is already pending or in progress on the change. */
  StewardAlreadyLive = 'steward_already_live',
  /**
   * The pull request looks exactly as it did when the last steward pass found
   * nothing it could act on; another pass would reach the same conclusion.
   */
  StewardPrUnchanged = 'steward_pr_unchanged',
  /** The last pass retried this same PR state; its backoff has not elapsed. */
  StewardBackoff = 'steward_backoff',
  /** Retries on this PR state are exhausted; a human has to look. */
  StewardRetriesExhausted = 'steward_retries_exhausted',
  /** `outcome` is only meaningful on steward activities. */
  OutcomeNotApplicable = 'outcome_not_applicable',
  /** `intent` is only meaningful on steward activities. */
  IntentNotApplicable = 'intent_not_applicable',
  /**
   * The workstream's `taskLimit` leaves no room for the changes being
   * created; triage leaves the signals `new` until an open change closes.
   */
  TaskLimitReached = 'task_limit_reached',
  /** No Factory credential was available, so the request was never sent. */
  NotAuthenticated = 'not_authenticated',
  /** The backend request failed without a machine-readable store code. */
  RequestFailed = 'request_failed',
}

/**
 * Why a version of a workstream's template-authored files was retained under
 * `skills-history/`.
 */
export enum SkillsHistoryReason {
  /** Taken by the worker pool right before dispatching a skills regeneration. */
  TemplateRegeneration = 'template-regeneration',
  /** The live files as they were when a retained version replaced them. */
  Restore = 'restore',
  /** Requested through `droid sf skills-retain`, typically before a hand edit. */
  Manual = 'manual',
}
