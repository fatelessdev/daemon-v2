/** Trigger type for an automation */
export enum AutomationTriggerType {
  Schedule = 'schedule',
  CI = 'ci',
  Slack = 'slack',
  Webhook = 'webhook',
  /**
   * Chained target: has no trigger of its own and runs only when another
   * automation lists it in `nextAutomationIds`. Remote-only (a Droid Computer
   * or an execution template); the backend dispatches it, so a pure-local
   * chain target cannot exist.
   */
  Automation = 'automation',
  /**
   * Started by GitHub App events on the repositories in
   * `triggerConfig.github`, with no workflow file in the repository (a
   * workflow file is `CI`).
   */
  Github = 'github',
}

/** Status of an automation */
export enum AutomationStatus {
  Active = 'active',
  Paused = 'paused',
  Degraded = 'degraded',
}

/**
 * Why the platform auto-paused an automation (absent for user-initiated
 * pauses). Stored plaintext on the automation doc, so values must stay
 * enum-like reason codes, never free text.
 */
export enum AutomationPausedReason {
  /** The automation's target computer was deleted. */
  ComputerDeleted = 'computer_deleted',
  /**
   * The Droid Computer hosting this automation is over capacity: more
   * automations than the per-computer cap, or more scheduled for the same
   * cron-minute than the per-minute cap (AUT-2354). Applied at dispatch to
   * automations that rank past the cap by `createdAt` order, so what already
   * existed keeps running and the excess are paused. Never applied to local
   * or BYOM automations.
   */
  ComputerOverCapacity = 'computer_over_capacity',
  /** Too many consecutive run failures, whatever started the runs. */
  ConsecutiveFailures = 'consecutive_failures',
  /**
   * The webhook automation's stored `payloadRegex` no longer compiles (a
   * filter saved before matching moved to RE2, using a construct RE2 cannot
   * express). No delivery can ever match it, so it is paused on the first
   * failed delivery rather than left to fail every one; editing the filter
   * is the fix, and resuming is on the owner.
   */
  InvalidPayloadRegex = 'invalid_payload_regex',
  /**
   * Managed (cloud) computers are switched off for the automation's org or
   * its computer owner (admin toggle, plan tier, subscription state, region),
   * so no run can start until an admin changes that.
   */
  ManagedComputersDisabled = 'managed_computers_disabled',
  /**
   * The human who owns the automation, or the one who owns its computer, is
   * no longer an active member of the org (removed, deactivated, or never
   * activated). Removing a member pauses every automation they own; the
   * automation stays paused until an admin restores the member and it is
   * resumed, or it is forked or recreated.
   */
  OwnerInactive = 'owner_inactive',
  /**
   * The automation's organization was deactivated. Every member is locked
   * out and the org's daemons can no longer authenticate, so no run can
   * succeed; paused rather than left to fail into `consecutive_failures`.
   * Reactivating the org does not resume it.
   */
  OrgDeactivated = 'org_deactivated',
  /**
   * The Droid Computer this automation runs on ran out of disk space
   * (`ENOSPC`), so it cannot create a run session or write a transcript.
   * Every automation targeting the computer is paused together: a full disk
   * is a property of the host, not of one automation, and it self-heals only
   * once the owner frees space. Detected from an `ENOSPC` failure or by
   * verifying the computer's live disk metrics when a run cannot start —
   * never from the broader `host_resources` bucket (read-only filesystem,
   * out of memory).
   */
  ComputerDiskFull = 'computer_disk_full',
  /**
   * A local automation's scheduled runs have silently not happened for so
   * long (machine asleep, dead, or uninstalled) that waiting any longer only
   * produces more "still down" alerts. Distinct from `consecutive_failures`
   * because a missed run is not a failed run: nothing was ever dispatched.
   */
  MissedRuns = 'missed_runs',
  /** The automation is linked to a Software Factory workstream. */
  WorkstreamInactive = 'workstream_inactive',
  /**
   * The workstream (Missions 2.0 mission) whose agent created this automation
   * was archived: its orchestrator session is archived, so nothing is left to
   * receive what the automation's runs report. Applied when the workstream
   * is archived (and, as a fallback, when a run is dispatched), only while
   * the automation's owner owns the orchestrator. Unarchiving the workstream
   * resumes it. Resuming it while the workstream stays archived keeps it
   * running until the workstream is next archived.
   */
  WorkstreamArchived = 'workstream_archived',
  /**
   * A shared-session run found its target session gone, no longer
   * reachable, or no longer on the automation's computer. Every later run
   * would fail the same way, so it is paused on the first such run rather
   * than after a streak; choosing another target session is the fix, and
   * resuming is on the owner.
   */
  TargetSessionUnavailable = 'target_session_unavailable',
}

/**
 * Non-run automation lifecycle events (AUT-1537). Recorded to the per-org
 * `automationEvents` subcollection so failure modes that never produce a run
 * record (auto-pause, dispatch skips, degradation) reach BigQuery through the
 * same Firestore export as `automationRuns`. Extensible: add a value here and
 * a matching reason enum below.
 */
export enum AutomationEventType {
  /** The platform paused the automation (see `AutomationPausedReason`). */
  AutoPaused = 'auto_paused',
  /** A retry failed and the automation was flipped to Degraded. */
  Degraded = 'degraded',
  /** A due dispatch was deferred (see `AutomationSkippedReason`). */
  Skipped = 'skipped',
  /**
   * A missed-run outage: an interval of scheduled slots that silently never
   * ran (machine asleep/dead/uninstalled), detected by the backend watchdog.
   * One doc per outage, keyed by its automation and `firstMissedSlot`
   * (`missedRunsOutageEventId` in `@factory/server/prem`), written
   * open (no `recoveredAt`) and overwritten in place when the outage closes.
   */
  MissedRuns = 'missed_runs',
}

/**
 * Why a `degraded` automation event fired. Stored plaintext on the event doc,
 * so values must stay enum-like reason codes, never free text.
 */
export enum AutomationDegradedReason {
  /** The automation's very first run failed. */
  InitialRunFailed = 'initial_run_failed',
  /** A scheduled retry failed after an earlier run failure. */
  RetryFailed = 'retry_failed',
}

/**
 * Why a `skipped` automation event fired. Stored plaintext on the event doc,
 * so values must stay enum-like reason codes, never free text.
 */
export enum AutomationSkippedReason {
  /** No authenticated connection was available to dispatch the due run. */
  DispatchSkipped = 'dispatch_skipped',
  /**
   * The run's self-hosted (BYOM) computer was offline or unreachable over the
   * relay, so the run did not start: Factory cannot wake a user machine.
   * Recorded for a run from any trigger and never as a failed run; a chained
   * start also carries `sourceAutomationId` / `sourceRunId`.
   */
  ComputerOffline = 'computer_offline',
  /**
   * Another machine reported this local automation, which runs only on the
   * machine that owns it, so the other machine does not run it. Recorded by
   * the sync route, one event per other machine, refreshed at most daily
   * while that machine keeps reporting the automation.
   */
  OwnedByAnotherHost = 'owned_by_another_host',
  // Chain dispatch skips (`nextAutomationIds`). Recorded on the *target*
  // automation, once per (source run, target), when the chain dispatcher
  // decided not to start it. None of these is a failed run of the target and
  // none feeds auto-pause. Every chain skip event carries
  // `sourceAutomationId` / `sourceRunId`.
  /** The target was deleted after the edge was authored (dangling id). */
  ChainTargetDeleted = 'target_deleted',
  /** The target is paused; a paused automation never starts. */
  ChainTargetPaused = 'target_paused',
  /**
   * The target's setup session has not finished writing its files
   * (`setupState` present and not `complete`), so a run would find nothing
   * to run.
   */
  ChainTargetSetupIncomplete = 'target_setup_incomplete',
  /**
   * The target belongs to a workstream that was archived, or is linked to a
   * Software Factory workstream. The dispatch is skipped, and the target
   * may also have been paused.
   */
  ChainTargetWorkstreamInactive = 'target_workstream_inactive',
  /**
   * The start was skipped for a run already in progress: the target's
   * self-hosted (BYOM) daemon predates concurrent runs and refused it, or
   * this (source run, target) start was already admitted. Also on events
   * stored before concurrent runs, when a chained start during a live run
   * was skipped.
   */
  ChainRunInProgress = 'run_in_progress',
  /**
   * The target can no longer be chain-started: it is no longer chain-triggered
   * (its trigger type changed), it belongs to a different owner than the
   * source, or it has no computer or template to run on, i.e. the invariants
   * create/update enforce no longer hold.
   */
  ChainTargetInvalid = 'target_invalid',
  /** The automations API is disabled for the target's org. */
  ChainAutomationsApiDisabled = 'automations_api_disabled',
  /** Template-backed target but SF template execution is disabled. */
  ChainTemplateExecutionDisabled = 'sf_template_execution_disabled',
  /**
   * The target's self-hosted (BYOM) daemon predates chain dispatch: it would
   * drop the chain fields and run the target as a manual run with no lineage,
   * so it is not asked to start it.
   */
  ChainDaemonIncompatible = 'daemon_incompatible',
  /**
   * The target runs on the organization default, which could not take the
   * run: the rollout or plan is off, the pool was full or had no usable
   * machine, or the config's service account or environment is unavailable.
   */
  ChainOrgDefaultUnavailable = 'org_default_unavailable',
  /**
   * The target is a Slack automation that runs as a service account of its
   * own, which could not take the run: the account is inactive or lost its
   * entitlement, its computer or environment is unavailable or busy, or it
   * lacks access to a repository in that environment. Also recorded where
   * Slack automations must run as a service account and the target still
   * runs as the member who created it (`sa_required`).
   */
  ChainServiceAccountUnavailable = 'service_account_unavailable',
}

/**
 * Persistent setup lifecycle of a scheduled automation whose scaffold was
 * deferred to an interactive setup session (`deferScaffold` create). The
 * creation/failed screens render from this field so a missed live event can
 * never strand the UI in "creating".
 */
export enum AutomationSetupState {
  /** Setup session owns scaffolding; files not yet observed on the computer. */
  Creating = 'creating',
  /**
   * The setup session is blocked waiting on user input (AskUser). Reported by
   * the owning daemon's pending-setup marker and mirrored onto the doc via
   * sync so non-connected clients can surface "waiting for your response".
   * Exempt from the backend setup timeout: waiting on a user is not a hang.
   */
  NeedsInput = 'needs_input',
  /** Scaffold observed on disk (daemon sync) or written by the backend. */
  Complete = 'complete',
  /**
   * Setup did not finish within the timeout and the backend's fallback
   * scaffold could not be delivered. Recovers to Complete on a later sync.
   */
  Failed = 'failed',
}

/** Setup status for CI automations that require a merged workflow file */
export enum CISetupStatus {
  /** PR has been created but not yet merged */
  PendingSetup = 'pending_setup',
  /** Workflow file exists on default branch and is active */
  Active = 'active',
  /** Workflow file was removed from the repo */
  Inactive = 'inactive',
  /** A PR to remove the workflow has been opened */
  PendingRemoval = 'pending_removal',
}

/** Status of a single automation run (used by daemon-core local run tracking) */
export enum AutomationRunStatus {
  InProgress = 'in_progress',
  Success = 'success',
  Failure = 'failure',
  Cancelled = 'cancelled',
}

export enum SlackAutomationSessionPrivacy {
  Private = 'private',
  Team = 'team',
}

/**
 * Where an automation's run identity and compute come from. Absent on a doc
 * means the automation's own target decides: `computerId`,
 * `executionTemplateId`, and `triggerConfig.serviceAccountId`.
 */
export enum AutomationRunConfig {
  /**
   * Follows the organization's default agent profile (its service
   * account, its Dynamic environment or Persistent pool, and its model),
   * read at run time so later admin changes apply without editing the
   * automation. Slack automations only.
   */
  OrgDefault = 'org_default',
}

/**
 * Terminal outcome of one inbound webhook delivery. `Dispatched` started a
 * run; every other status answers "why didn't it run": the payload filter
 * (`Filtered`), redelivery dedup (`Deduped`), the hourly run cap (`Capped`),
 * a paused automation or in-flight run (`Skipped`), or a dispatch failure
 * (`Failed`, with a machine-readable `failureReason`).
 */
export enum AutomationWebhookDeliveryStatus {
  Dispatched = 'dispatched',
  Filtered = 'filtered',
  Deduped = 'deduped',
  Capped = 'capped',
  Skipped = 'skipped',
  Failed = 'failed',
}

/**
 * Terminal outcome of one inbound Slack message evaluated by a Slack
 * automation. `Dispatched` started a run; every other status answers "why
 * didn't it run": the trigger filters (`Filtered`: message source, excluded
 * keyword or author, keyword mismatch), the duplicate-dispatch guard
 * (`Deduped`), a deactivated org (`Skipped`), or a dispatch failure
 * (`Failed`). Every non-dispatched status carries a machine-readable
 * `failureReason`. A paused automation is not resolved as a channel listener,
 * so it records nothing.
 */
export enum AutomationSlackDeliveryStatus {
  Dispatched = 'dispatched',
  Filtered = 'filtered',
  Deduped = 'deduped',
  Skipped = 'skipped',
  Failed = 'failed',
  /**
   * The run waits for a worker in the pool's capacity queue. The row moves to
   * `Dispatched` when it starts, or `Failed` with a `queue_*` reason when it
   * ends first.
   */
  Queued = 'queued',
}

/** Stable identifier for each known structured CI workflow mode. */
export enum CIWorkflowModeId {
  CodeReview = 'code-review',
  Wiki = 'wiki',
  Qa = 'qa',
  SecurityAudit = 'security-audit',
  CodeWalkthrough = 'code-walkthrough',
}

/** GitHub event family that triggers a CI workflow. */
export enum GithubTriggerEventId {
  PrOpened = 'pr-opened',
  PullRequest = 'pull-request',
  CommentAdded = 'comment-added',
  Push = 'push',
  LabelChange = 'label-change',
  ChecksCompleted = 'checks-completed',
}

/** How deeply the Code Review workflow reviews a pull request. */
export enum CIReviewDepth {
  Deep = 'deep',
  Shallow = 'shallow',
}

/** What the QA workflow does with what it learns from a new failure. */
export enum CIQaFailureLearning {
  SuggestInReport = 'suggest_in_report',
  AutoCommit = 'auto_commit',
  OpenPr = 'open_pr',
}

/** How often the Code Review workflow refreshes its learned review guidelines. */
export enum ReviewGuidelinesCadence {
  Weekly = 'weekly',
  Monthly = 'monthly',
}

/** GitHub plan tiers we surface on CI owner / org payloads. */
export enum CIRepositoryOwnerPlan {
  Free = 'free',
  Team = 'team',
  Business = 'business',
  BusinessPlus = 'business_plus',
  Enterprise = 'enterprise',
  Unknown = 'unknown',
}
