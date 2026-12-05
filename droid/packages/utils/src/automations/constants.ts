import { AutomationRunStatus } from '@factory/common/api/v0/automations';
import { MISSED_RUN_AUTO_PAUSE_DAYS } from '@factory/common/automations';

import type { AutomationRunRecord } from '@factory/common/automations';

/**
 * Upper bound on the slot-expansion loop when counting missed occurrences
 * (an `* * * * *` schedule missing for a month is ~43k slots). Counts that
 * hit the cap are floors, not exact values.
 */
export const MISSED_SLOT_COUNT_CAP = 1000;

/**
 * How long the missed-run sweep defers its next look at an outage it has
 * reported: one "still down" report a day, in step with the owner's digest.
 */
export const MISSED_RUN_SNOOZE_MS = 24 * 60 * 60 * 1000;

/** Upper bound of the delay-only jitter on a snooze, so one sweep's reports do not all come due together. */
export const MISSED_RUN_SNOOZE_JITTER_MS = 2 * 60 * 60 * 1000;

/**
 * Age of a reported outage, from its first missed slot, at which the sweep
 * pauses the automation (`pausedReason: missed_runs`) instead of reporting
 * it again. The owner-facing copy quotes the same day count.
 */
export const MISSED_RUN_AUTO_PAUSE_MS =
  MISSED_RUN_AUTO_PAUSE_DAYS * 24 * 60 * 60 * 1000;

/**
 * How far back a sweep's fresh pass reaches: three cron intervals, so a row
 * that came due since the last sweep is visited first even when one sweep
 * was skipped. Older rows are the ring's.
 */
export const MISSED_RUN_FRESH_WINDOW_MS = 90 * 60 * 1000;

/**
 * Longest one sweep visit may take. A visit is a handful of reads and
 * writes against one organization's authority, and a Prem request aborts at
 * 10 s, so a visit past this is stuck: its row is held, and an authority
 * whose read took this long is not asked again in that sweep.
 */
export const MISSED_RUN_VISIT_TIMEOUT_MS = 30 * 1000;

/**
 * How long a deferScaffold create may stay `creating` before the read paths
 * stop waiting for its setup session and reconcile the doc.
 */
export const AUTOMATION_SETUP_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The same cap for a template-backed setup a daemon has reported
 * (`setupSessionId` is only ever mirrored from those reports). That daemon
 * reports `failed` itself if the session dies, and no fallback scaffold can be
 * pushed to the ephemeral template Computer, so the 5-minute cap would only
 * fail a setup that is still running. The longer cap still catches a daemon
 * that went silent.
 */
export const DAEMON_TRACKED_TEMPLATE_SETUP_TIMEOUT_MS = 60 * 60 * 1000;

/** Pending-setup reports one sync may mirror; the remainder waits for the next one. */
export const MAX_PENDING_SETUPS_PER_SYNC = 100;

/** Deletions one snapshot may propagate; the remainder waits for the next one. */
export const MAX_SNAPSHOT_TOMBSTONES_PER_SYNC = 50;

/**
 * How long a sync that changes nothing else about a definition may leave
 * its `lastSyncedAt` alone. Every daemon re-reports all of its automations
 * on each reconcile, and re-stamping the attestation every time would cost a
 * write per automation per reconcile; this keeps it fresh enough for the
 * sweep grace below at a fraction of that.
 */
export const SYNC_ATTESTATION_REFRESH_MS = 10 * 60_000;

/**
 * A definition attested this recently (its `lastSyncedAt` was refreshed by a
 * sync reporting its files) is never snapshot-tombstoned, even when a marker
 * omits it. This is the server-side backstop against stale markers the
 * daemon-side serialization cannot cover: a second daemon process sharing a
 * cloned host.json identity, or any future client race. An actively-synced
 * definition re-attests within SYNC_ATTESTATION_REFRESH_MS plus one daemon
 * reconcile interval (5 minutes), and the grace leaves room for a failed
 * reconcile on top before a contradicting marker can win. A truly deleted
 * automation stops being attested and is swept by the first marker past the
 * grace; kept well under the daemon's hourly snapshot heartbeat, so that
 * heartbeat marker always finds such a record past its grace.
 */
export const SNAPSHOT_SWEEP_ATTESTATION_GRACE_MS = 25 * 60_000;

/** The longest daemon-reported build version a sync stamps; a longer one is dropped. */
export const SYNC_DAEMON_VERSION_MAX_LENGTH = 64;

/**
 * Prompt-side cap on the context injected after a run's instructions: a
 * webhook payload, or the output of the upstream run that started a chained
 * run. The webhook receiver already rejects bodies over 200 KB; this belt
 * keeps a large accepted payload from crowding the automation's own
 * instructions out of the context window.
 */
export const RUN_TRIGGER_CONTEXT_MAX_CHARS = 32_000;

/**
 * Cap on the upstream run's output inside a chain run's context. The block's
 * own lines (outcome, source session) share `RUN_TRIGGER_CONTEXT_MAX_CHARS`
 * with the output, so the output is cut first with room left for them and
 * the block builder's cap never cuts the same text a second time.
 */
export const UPSTREAM_RUN_OUTPUT_MAX_CHARS =
  RUN_TRIGGER_CONTEXT_MAX_CHARS - 2_000;

/**
 * Why a store refuses a file operation before the engine's rules are
 * reached (`planAutomationFileOperation`); see `AutomationFilePlanRefusal`.
 * A cloud store answers one over the wire as a string, and its reader
 * narrows to these.
 */
export const AUTOMATION_FILE_PLAN_REFUSALS = [
  'invalid_operation',
  'invalid_name',
  'duplicate_path',
  'content_not_synced',
  'too_large',
  'path_collision',
] as const;

/**
 * Run status a shared-session row reports: its delivery state, when known, is
 * the run's whole outcome (posted into the session or not), so the row never
 * shows a status that disagrees with it.
 */
export const SHARED_SESSION_STATUS_BY_DELIVERY: Record<
  NonNullable<NonNullable<AutomationRunRecord['delivery']>['status']>,
  AutomationRunStatus
> = {
  delivered: AutomationRunStatus.Success,
  failed: AutomationRunStatus.Failure,
  pending: AutomationRunStatus.InProgress,
};
