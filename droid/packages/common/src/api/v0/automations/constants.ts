import {
  AutomationDegradedReason,
  AutomationEventType,
  AutomationPausedReason,
  AutomationSkippedReason,
  CIWorkflowModeId,
  ReviewGuidelinesCadence,
} from './enums';

import type { AutomationOwnerFacingSkippedReason } from '../../../automations/types';
import type { CIWorkflowMode, CronFieldBounds, CronParts } from './types';

export const AUTOMATION_NAME_MAX_LENGTH = 128;
export const AUTOMATION_DESCRIPTION_MAX_LENGTH = 1024;

/**
 * The most repositories one GitHub automation may list. Each adds an entry to
 * the automation document and to its lookup index, so the cap keeps a full
 * list, beside a prompt at `AUTOMATION_PROMPT_MAX_BYTES`, inside Firestore's
 * 1 MiB document limit.
 */
export const GITHUB_TRIGGER_MAX_REPOS = 1000;

/** Cron (UTC) of the review guidelines refresh job for each cadence. */
export const REVIEW_GUIDELINES_CADENCE_CRON: Record<
  ReviewGuidelinesCadence,
  string
> = {
  [ReviewGuidelinesCadence.Weekly]: '0 9 * * 1',
  [ReviewGuidelinesCadence.Monthly]: '0 9 1 * *',
};

/**
 * Cron (UTC) the Security Audit CI workflow runs on when it is created or
 * edited without one: weekly on Monday 06:00, matching the security-review
 * docs' "Periodic scan in CI" example. The create form's schedule chip opens
 * on it.
 */
export const SECURITY_AUDIT_DEFAULT_CRON = '0 6 * * 1';

/**
 * Upper bound on an automation prompt (the HEARTBEAT.md body), in UTF-8
 * bytes. The prompt is stored as one field of the automation's Firestore
 * doc, and Firestore rejects any document over 1,048,576 bytes; CMEK orgs
 * additionally store the field encrypted (base64 expands it ~4/3). 256 KiB
 * leaves headroom for both plus every other field on the doc, and is far
 * beyond any prompt an author writes by hand: a prompt that reaches it has
 * been growing on its own (a run appending to its own HEARTBEAT.md), and
 * rejecting it is what stops that loop from taking the whole sync down.
 */
export const AUTOMATION_PROMPT_MAX_BYTES = 256 * 1024;

export const AUTOMATION_RUN_STATS_DEFAULT_WINDOW_DAYS = 7;
export const AUTOMATION_RUN_STATS_MAX_WINDOW_DAYS = 90;

// Safety bound on the read so a caller cannot amplify record reads by
// requesting a wide window against a high-volume org. Generous enough that
// aggregate counts are effectively complete for normal usage.
export const AUTOMATION_RUN_STATS_MAX_RUNS = 5000;

/**
 * Every reason code an automation event (AUT-1537) may carry, across all
 * event types. Kept as one flat list so the event schema can validate `reason`
 * without knowing the event type, and drop an unknown/future code rather than
 * reject the whole doc (older readers stay forward-compatible).
 */
export const AUTOMATION_EVENT_REASONS: readonly string[] = [
  ...Object.values(AutomationPausedReason),
  ...Object.values(AutomationDegradedReason),
  ...Object.values(AutomationSkippedReason),
];

/**
 * The `skipped` reasons the owner sees in Run Alerts: every skipped reason
 * except the daemon's per-poll `dispatch_skipped`. Each records one decision
 * not to start a run: a chained start the chain dispatcher declined, written
 * at most once per (source run, target), or a run of any trigger skipped
 * because its self-hosted computer was offline. The sync's
 * `owned_by_another_host` warning instead keeps one event per other machine
 * that reports a local automation, refreshed at most daily. See
 * {@link AUTOMATION_RUN_ALERT_EVENT_TYPES}.
 */
export const AUTOMATION_OWNER_FACING_SKIPPED_REASONS: readonly AutomationOwnerFacingSkippedReason[] =
  Object.values(AutomationSkippedReason).filter(
    (reason): reason is AutomationOwnerFacingSkippedReason =>
      reason !== AutomationSkippedReason.DispatchSkipped
  );

/**
 * The `AutomationEventType`s surfaced to the owner in Run Alerts: state
 * transitions the platform made on their behalf that produce no run record
 * and would otherwise be invisible in-app.
 *
 * `skipped` is surfaced only for the reasons in
 * {@link AUTOMATION_OWNER_FACING_SKIPPED_REASONS}; the reader filters on
 * reason. The daemon's `dispatch_skipped` re-fires on every poll for as long
 * as the daemon lacks a connection, and the resulting gap in scheduled runs
 * is already reported once, as a single `missed_runs` outage, so listing
 * those skips would restate one incident thousands of times. An owner-facing
 * skip, by contrast, is one decision about one run (a chained start, a
 * webhook or Slack event, a manual run) and is the only record the owner gets
 * of why that run did not start.
 */
export const AUTOMATION_RUN_ALERT_EVENT_TYPES = [
  AutomationEventType.AutoPaused,
  AutomationEventType.Degraded,
  AutomationEventType.Skipped,
] as const;

/**
 * Why a `missed_runs` outage event was closed: the automation ran again
 * (`recovered`), or the outage became moot because the automation was
 * deleted / paused or its schedule was rewritten. Shared by the backend
 * watchdog (writer) and the Run Alerts UI (reader).
 */
export const AUTOMATION_MISSED_RUN_CLOSED_REASONS = [
  'recovered',
  'deleted',
  'paused',
  'schedule_changed',
] as const;

/**
 * Which detector observed a `missed_runs` outage first: the recovery check
 * that runs on every stamp/clear event, or the periodic watchdog cron sweep.
 */
export const AUTOMATION_MISSED_RUN_DETECTORS = [
  'recovery',
  'watchdog',
] as const;

/**
 * Failure-rate at or above which an automation is flagged as unhealthy
 * (inclusive). Shared by the backend health heuristic and the frontend so the
 * two never diverge.
 */
export const AUTOMATION_HEALTH_FAILED_RATE_THRESHOLD = 0.2;

/**
 * Minimum failed-run count for a scheduled (high/medium cadence) automation to
 * be flagged (inclusive). The low-cadence bucket has no minimum-count floor.
 */
export const AUTOMATION_HEALTH_MIN_FAILED_COUNT = 2;

/** Terminal-run sample size used to evaluate the low-cadence bucket. */
export const AUTOMATION_HEALTH_LAST_N_RUNS = 10;

/**
 * Maximum number of automation ids accepted by a single POST
 * /api/v0/automations/health request. The frontend chunks its full id set to
 * stay under this cap.
 */
export const AUTOMATION_HEALTH_MAX_BATCH = 50;

/**
 * The evaluation windows an automation's health summary can be computed over.
 * `day`/`week` are the scheduled-cadence count windows; `last10` is the
 * low-cadence last-N-terminal-runs sample. The derived `AutomationHealthWindow`
 * union lives in `types.ts`.
 */
export const AUTOMATION_HEALTH_WINDOWS = ['day', 'week', 'last10'] as const;

/**
 * The five cron fields. Every reader of a cron expression (admission, both
 * schedulers, the humanizer) expands its fields against these.
 */
export const CRON_FIELD_BOUNDS = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dayOfMonth: { min: 1, max: 31 },
  month: {
    min: 1,
    max: 12,
    aliases: {
      JAN: 1,
      FEB: 2,
      MAR: 3,
      APR: 4,
      MAY: 5,
      JUN: 6,
      JUL: 7,
      AUG: 8,
      SEP: 9,
      OCT: 10,
      NOV: 11,
      DEC: 12,
    },
  },
  dayOfWeek: {
    min: 0,
    max: 7,
    aliases: { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 },
  },
} satisfies Record<keyof CronParts, CronFieldBounds>;

/**
 * Lifecycle states of one persisted automation run record. Distinct from the
 * `AutomationRunStatus` enum, which daemon-core uses for local run tracking.
 * `pending` and `delivered` belong to shared-session runs, which are delivered
 * into an existing session instead of running in one of their own. The
 * derived `AutomationRunRecordStatus` union lives in `types.ts`.
 */
export const AUTOMATION_RUN_RECORD_STATUSES = [
  'running',
  'completed',
  'failed',
  'pending',
  'delivered',
] as const;

/**
 * The run record statuses of a settled run: a shared-session run settles
 * `delivered`, any other run `completed`, and either can settle `failed`.
 * Health counts and failure rates are taken over these. The derived
 * `AutomationRunTerminalStatus` union lives in `types.ts`.
 */
export const AUTOMATION_RUN_TERMINAL_STATUSES = [
  'completed',
  'delivered',
  'failed',
] as const satisfies ReadonlyArray<
  (typeof AUTOMATION_RUN_RECORD_STATUSES)[number]
>;

export const CI_EDIT_ACTIONS = ['edit', 'delete', 'create'] as const;
export const CI_EDIT_STATUSES = [
  'pending',
  'ready',
  'failed',
  'closed',
] as const;

/**
 * Registry of "known" CI workflow modes that get a custom, structured edit
 * experience. To add a new mode:
 *   - append an entry here with a unique id (from `CIWorkflowModeId`) and the
 *     workflow filenames it owns,
 *   - add a payload interface to `types.ts` + extend `CIModeChanges`,
 *   - register a frontend body component in `packages/frontend/.../ci-modes/`,
 *   - register a backend prompt-section builder in
 *     `apps/backend/.../ci-mode-prompts/`.
 *
 * Anything not matching a registered mode falls back to the generic CI
 * editor (raw YAML + prompt + schedule).
 */
export const CI_WORKFLOW_MODES: ReadonlyArray<CIWorkflowMode> = [
  {
    id: CIWorkflowModeId.CodeReview,
    displayName: 'Code Review',
    filenames: [
      'factory-review.yml',
      'factory-review.yaml',
      'code-review.yml',
      'code-review.yaml',
      'droid-review.yml',
      'droid-review.yaml',
      'security-review.yml',
      'security-review.yaml',
      'review.yml',
      'review.yaml',
      'droid.yml',
      'droid.yaml',
    ],
  },
  {
    id: CIWorkflowModeId.Wiki,
    displayName: 'Wiki',
    /** Filename installed by the install-wiki built-in skill. */
    filenames: ['droid-wiki-refresh.yml', 'droid-wiki-refresh.yaml'],
  },
  {
    id: CIWorkflowModeId.Qa,
    displayName: 'QA',
    /** Filename installed by the install-qa built-in skill. */
    filenames: ['qa.yml', 'qa.yaml'],
  },
  {
    id: CIWorkflowModeId.SecurityAudit,
    displayName: 'Security Audit',
    /**
     * Canonical filename for the scheduled full-codebase security audit
     * (docs: security-review "Periodic scan in CI").
     */
    filenames: ['deep-security-review.yml', 'deep-security-review.yaml'],
  },
  {
    id: CIWorkflowModeId.CodeWalkthrough,
    displayName: 'Code Walkthrough',
    filenames: ['droid-code-walkthrough.yml', 'droid-code-walkthrough.yaml'],
  },
];

/**
 * Query opt-ins for the webhook and chained (`automation`) trigger types,
 * which the automation list and read routes leave out by default so a
 * client predating a trigger type does not fail its parse on one
 * (`ListAutomationsQuerySchema`, `GetAutomationQuerySchema`). One string
 * per flag: a client whose version floats free of the backend's (the CLI)
 * steps down a flag at a time on a 400, newest first; a client deployed
 * with the backend (the web app) asks for all of them.
 */
export const INCLUDE_WEBHOOK_TRIGGERS_QUERY = 'includeWebhookTriggers=true';
const INCLUDE_AUTOMATION_TRIGGERS_QUERY = 'includeAutomationTriggers=true';
export const INCLUDE_ALL_TRIGGER_TYPES_QUERY = `${INCLUDE_WEBHOOK_TRIGGERS_QUERY}&${INCLUDE_AUTOMATION_TRIGGERS_QUERY}`;

/**
 * `metadata.errorType` of the 404 the memory file route answers when the
 * cloud copy has no file at the path. A client treats only this 404 as a
 * missing file; a 404 without it (the memory routes are off for the
 * organization, or the automation is not visible) is a refusal.
 */
export const AUTOMATION_MEMORY_FILE_NOT_FOUND_ERROR_TYPE =
  'AUTOMATION_MEMORY_FILE_NOT_FOUND';

/**
 * `metadata.errorType` of the 404 the skill file route answers when the
 * cloud copy has no such skill or file. As for memory, a client treats only
 * this 404 as a missing file: an older backend without the route answers
 * 404 too, and that must not read as a file to remove from a local copy.
 */
export const AUTOMATION_SKILL_FILE_NOT_FOUND_ERROR_TYPE =
  'AUTOMATION_SKILL_FILE_NOT_FOUND';

/**
 * `metadata.errorType` of the 424 the memory edit and run outcome routes
 * answer when a change landed in part: the hosting computer may have
 * applied an edit, or changed its `runs.json`, before the connection to it
 * dropped; its `runs.json` carries an outcome change the backend's record
 * could not take; or the record took it and the mirrored copy an execution
 * template's next run reads did not. Every other refusal of these routes is
 * decided before anything is written, so a client reads this one as "check
 * before retrying" rather than as nothing changed.
 */
export const AUTOMATION_PARTIAL_CHANGE_ERROR_TYPE = 'AUTOMATION_PARTIAL_CHANGE';

/**
 * Longest memory file path the memory routes take, in UTF-16 code units: a
 * bound on the request before the path is classified, well over any path
 * the per-segment byte limit admits.
 */
export const AUTOMATION_MEMORY_PATH_MAX_LENGTH = 1024;
