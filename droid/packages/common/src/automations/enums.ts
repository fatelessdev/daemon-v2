/** Named schedule cadences */
export enum AutomationScheduleCadence {
  Daily = 'daily',
  Weekly = 'weekly',
  Monthly = 'monthly',
}

/** Types of validation issues */
export enum AutomationValidationIssueType {
  MissingFile = 'missing_file',
  InvalidFrontmatter = 'invalid_frontmatter',
  InvalidSchedule = 'invalid_schedule',
  ParseError = 'parse_error',
}

// =============================================================================
// Control-plane enums
// =============================================================================

/**
 * Control-plane error codes.
 *
 * These codes enable deterministic error handling across CLI/desktop surfaces.
 */
export enum AutomationErrorCode {
  /** Automation with the given ID was not found */
  NotFound = 'AUTOMATION_NOT_FOUND',
  /** Automation already exists with the given ID */
  AlreadyExists = 'AUTOMATION_ALREADY_EXISTS',
  /** Invalid automation ID format */
  InvalidId = 'INVALID_AUTOMATION_ID',
  /** Invalid configuration (e.g., invalid schedule) */
  InvalidConfig = 'INVALID_AUTOMATION_CONFIG',
  /** Automation is already in the requested state */
  AlreadyInState = 'ALREADY_IN_STATE',
  /** A run is already in progress for this automation */
  RunInProgress = 'RUN_IN_PROGRESS',
  /** Heartbeat execution failed */
  ExecutionFailed = 'EXECUTION_FAILED',
  /** General internal error */
  InternalError = 'INTERNAL_ERROR',
}

/**
 * First-class, trigger-agnostic identifier for the template an automation was
 * created from. `undefined` denotes a custom (non-templated) automation.
 * SDLC-stage template values intentionally match `CIWorkflowModeId` so CI
 * automations can be categorized from their mode.
 */
export enum AutomationTemplateId {
  CodeReview = 'code-review',
  Qa = 'qa',
  Wiki = 'wiki',
  SecurityAudit = 'security-audit',
  CodeWalkthrough = 'code-walkthrough',
  Triage = 'triage',
  IncidentResponse = 'incident-response',
  /**
   * Templates-page starters: prefilled instances of the Scheduled, Slack,
   * Webhook, and Custom GitHub create flows. Stamped so adoption can be
   * measured per starter; no run-time behavior keys off these values. The
   * GitHub starters are workflow files in the customer repo and are
   * classified by workflow name rather than stamped.
   */
  TicketToPr = 'ticket-to-pr',
  PrReviewer = 'pr-reviewer',
  DailyStatusDigest = 'daily-status-digest',
  CodeHealth = 'code-health',
  MeetingNotesSync = 'meeting-notes-sync',
  ErrorTriage = 'error-triage',
  SlackDigest = 'slack-digest',
  SlackBugFixer = 'slack-bug-fixer',
  ChannelQa = 'channel-qa',
  SlackTicketFiler = 'slack-ticket-filer',
  AlertResponder = 'alert-responder',
  CiFailureTriage = 'ci-failure-triage',
  NewIssueInvestigator = 'new-issue-investigator',
  ReviewCommentFixer = 'review-comment-fixer',
  TestCoverage = 'test-coverage',
  DocsRefresh = 'docs-refresh',
}

/**
 * Surface an automation was created from. Stamped once at creation and never
 * updated, so it explains how an automation ended up tied to a local machine
 * vs. a computer. `undefined` on pre-existing docs means unknown.
 */
export enum AutomationCreationSource {
  /** Web app create flow */
  Web = 'web',
  /** Desktop app create flow */
  Desktop = 'desktop',
  /** CLI agent tool (create_automation) */
  Cli = 'cli',
  /** CLI `/automations` TUI menu */
  CliMenu = 'cli-menu',
  /** Direct v0 API create without a declared source */
  Api = 'api',
  /** Daemon file sync created the doc and the on-disk files carried no source */
  Sync = 'sync',
  /** Forked from another automation */
  Fork = 'fork',
}

/** Privacy level for an automation */
export enum AutomationPrivacyLevel {
  /** Only visible to the creator */
  Private = 'private',
  /** Visible to all members of the organization */
  Organization = 'organization',
}

/**
 * Discriminates the setup/creation session from real scheduled runs in the run
 * history. Mirrors the automation session tag's `metadata.type`. The creation
 * session is the first thing that ever happens for an automation and is
 * surfaced as the earliest entry, labeled "create".
 */
export enum AutomationRunType {
  /** The initial setup/creation session for the automation */
  Create = 'create',
  /** A real scheduled or manual run */
  Run = 'run',
}

/**
 * How a caller of the daemon run-report routes (runs/failure, runs/verdict)
 * is entitled to report on a run, as Global and Prem each classify it.
 */
export enum RunReportAuthority {
  /** The automation's owner: the daemon of a local automation reports as it. */
  Owner = 'owner',
  /**
   * The principal (service account or human) that owns the computer hosting
   * the automation: that computer's daemon runs the automation on the
   * owner's behalf and authenticates as its own owner.
   */
  HostingComputerOwner = 'hosting_computer_owner',
  /**
   * Any other org member of an org-visible automation, for a session that
   * already carries a run record for it. Evidence that a run exists, not
   * that the caller observed it: enough to record a reported outcome, not
   * to start anything on the owner's behalf.
   */
  RunBackedSession = 'run_backed_session',
}

/**
 * An automation-level effect of a run outcome, named when it could not be
 * applied so a retry resumes it. Only Global sends the owner alert; Prem
 * has no mail channel and never produces `OwnerAlert`.
 */
export enum DispatchEffect {
  LatestRun = 'latest_run',
  ScheduledSlot = 'scheduled_slot',
  FailureStreakReset = 'failure_streak_reset',
  OwnerAlert = 'owner_alert',
  FailureCount = 'failure_count',
}
