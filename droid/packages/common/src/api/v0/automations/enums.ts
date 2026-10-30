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
  /** Too many consecutive scheduled run failures. */
  ConsecutiveFailures = 'consecutive_failures',
  /**
   * Managed (cloud) computers are switched off for the automation's org or
   * its computer owner (admin toggle, plan tier, subscription state, region),
   * so no run can start until an admin changes that.
   */
  ManagedComputersDisabled = 'managed_computers_disabled',
  /**
   * The human who owns the automation's computer is no longer an active
   * member of the org (removed, deactivated, or never activated), so the
   * computer cannot run as them until an admin restores the member or the
   * automation moves to another computer.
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
  /**
   * The Software Factory workstream this automation is linked to was paused,
   * archived, or deleted. Applied only to remote (backend-scheduled) linked
   * automations, regardless of who owns them; activating a paused workstream
   * again resumes them.
   */
  WorkstreamInactive = 'workstream_inactive',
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
   * One doc per outage, keyed `${automationId}_${firstMissedSlot}`, written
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
  /** The target already has a run in progress (also on its daemon). */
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
   * The target runs on a self-hosted (BYOM) machine that was offline or
   * unreachable over the relay; Factory cannot wake a user machine.
   */
  ChainComputerOffline = 'computer_offline',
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
