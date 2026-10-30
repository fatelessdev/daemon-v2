import {
  AutomationDegradedReason,
  AutomationEventType,
  AutomationPausedReason,
  AutomationSkippedReason,
  CIWorkflowModeId,
  ReviewGuidelinesCadence,
} from './enums';

import type { CIWorkflowMode } from './types';
import type { AutomationChainSkippedReason } from '../../../automations/types';

export const AUTOMATION_NAME_MAX_LENGTH = 128;
export const AUTOMATION_DESCRIPTION_MAX_LENGTH = 1024;

/** Cron (UTC) of the review guidelines refresh job for each cadence. */
export const REVIEW_GUIDELINES_CADENCE_CRON: Record<
  ReviewGuidelinesCadence,
  string
> = {
  [ReviewGuidelinesCadence.Weekly]: '0 9 * * 1',
  [ReviewGuidelinesCadence.Monthly]: '0 9 1 * *',
};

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
 * The `skipped` reasons written by the chain dispatcher (`nextAutomationIds`),
 * as opposed to the daemon's per-poll `dispatch_skipped`. Each is emitted at
 * most once per (source run, target), so they are safe to surface in Run
 * Alerts; see {@link AUTOMATION_RUN_ALERT_EVENT_TYPES}.
 */
export const AUTOMATION_CHAIN_SKIPPED_REASONS: readonly AutomationChainSkippedReason[] =
  Object.values(AutomationSkippedReason).filter(
    (reason): reason is AutomationChainSkippedReason =>
      reason !== AutomationSkippedReason.DispatchSkipped
  );

/**
 * The `AutomationEventType`s surfaced to the owner in Run Alerts: state
 * transitions the platform made on their behalf that produce no run record
 * and would otherwise be invisible in-app.
 *
 * `skipped` is surfaced only for the chain reasons in
 * {@link AUTOMATION_CHAIN_SKIPPED_REASONS}; the reader filters on reason. The
 * daemon's `dispatch_skipped` re-fires on every poll for as long as the
 * daemon lacks a connection, and the resulting gap in scheduled runs is
 * already reported once, as a single `missed_runs` outage, so listing those
 * skips would restate one incident thousands of times. A chain skip, by
 * contrast, is one decision per source run and is the only record the owner
 * gets of why the target did not start.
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

export const CRON_DAY_OF_WEEK_ALIASES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export const CRON_MONTH_ALIASES: Record<string, number> = {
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
};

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
