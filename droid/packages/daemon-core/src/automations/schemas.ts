import { z } from 'zod';

import {
  AutomationSyncTargetSessionSchema,
  AutomationSyncOrganizationPauseEpochSchema,
} from '@factory/common/api/backend';
import { AutomationRunOutcomeOverrideFieldsSchema } from '@factory/common/automations';
import { AutomationModelFallbackSchema } from '@factory/droid-sdk-core/protocol/daemon';
import { AutomationRunOutcomeStatusSchema } from '@factory/droid-sdk-core/protocol/droid';

import type { InFlightRunSessionMarkerRecord } from './types';
import type { AutomationRunOutcomeStatus } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Schema for automation persistent state.
 *
 * Stored at `<automationPath>/memory/state.json`. Written deterministically by
 * the daemon: AutomationSyncService seeds `runCount` + `lastRunAt` +
 * `lastRunId` + `lastRunSessionId` when a run session is registered (all
 * trigger sources and execution locations) and sets `lastRunStatus` to the
 * terminal outcome when the run completes or fails. The poller additionally
 * records `lastRunStatus: failure` for scheduled dispatches that died before a
 * session was initialized. The agent never writes run-outcome fields.
 *
 * All fields are optional so the dispatch-time and completion-time writers can
 * round-trip safely via `.passthrough()` merge semantics without clobbering the
 * other side's data.
 */
export const AutomationStateSchema = z
  .object({
    /**
     * Stable automation UUID. Written by `ensureAutomationId` in
     * droid-core/loadAutomation.ts. This used to live in HEARTBEAT.md
     * frontmatter but moved here so HEARTBEAT.md can be shared across
     * organizations without colliding Firestore doc IDs.
     */
    id: z.string().optional(),
    /**
     * Software Factory workstream id this automation was created for. Stamped
     * once at scaffold time and never mutated by the run-outcome writers. Lives
     * here (not HEARTBEAT.md frontmatter) for the same reason as `id`: it is
     * org-scoped backend metadata that must not travel when HEARTBEAT.md is
     * shared or forked across organizations.
     */
    workstreamId: z.string().optional(),
    /**
     * Whether the current pause was imposed by the linked workstream
     * lifecycle. Distinguishes draft pauses from user-requested pauses so
     * activation only resumes schedules owned by the lifecycle.
     */
    workstreamLifecyclePaused: z.boolean().optional(),
    /** Organization epoch durably paused for, never inferred from a shared cloud acknowledgement. */
    organizationPauseEpoch: AutomationSyncOrganizationPauseEpochSchema,
    lastRunAt: z.string().optional(),
    lastRunId: z.string().optional(),
    /**
     * Droid session id of the last dispatched run. Seeded at run-session
     * registration so clients can deep-link run history entries to their
     * sessions.
     */
    lastRunSessionId: z.string().optional(),
    /**
     * Terminal outcome of the last run. Written by the daemon: the poller sets
     * `failure` when a dispatch never starts a run, and AutomationSyncService
     * sets `success` when the session completes (or `failure` on a tracked run
     * failure). Holds the last terminal result, so it is unchanged while a run
     * is in flight.
     */
    lastRunStatus: z.string().optional(),
    /**
     * Number of runs that started a session. Seeded at run-session
     * registration (AutomationSyncService.registerAutomationRun), which every
     * dispatch path passes through; dispatches that fail pre-session are not
     * counted.
     */
    runCount: z.number().optional(),
    /**
     * The backend's last verdict on this automation's target session, from
     * the sync response. A shared-session run is delivered only while this
     * names the HEARTBEAT.md `targetSessionId` as `confirmed`; an
     * `unavailable` verdict fails the run without loading the session, and
     * a `disabled` one (delivery turned off for the organization) skips it
     * locally. Persisted so delivery keeps working while the backend is
     * unreachable, as long as the file still names the confirmed session.
     */
    targetSession: AutomationSyncTargetSessionSchema.optional(),
    /**
     * Shared-session run reports (RecordRunDeliveryRequest bodies) the
     * backend has not acknowledged yet, replayed until it answers. Kept loose
     * so one malformed entry never makes the whole state unreadable; each is
     * read with PendingRunReportSchema.
     */
    pendingRunReports: z.array(z.unknown()).optional(),
    /**
     * True when this copy of the automation was written onto a Computer
     * provisioned from an execution template for one run: nothing on this
     * disk outlives the run, so the cloud copy of `memory/` is the source
     * of truth and the memory tools of the run change it through the
     * backend, then refresh the local files from what it holds. Written by
     * the RUN_AUTOMATION handler from the backend's dispatch request.
     */
    hostedOnExecutionTemplate: z.boolean().optional(),
  })
  .passthrough();

export type AutomationState = z.infer<typeof AutomationStateSchema>;

/**
 * The template-hosting mark alone, for the readers that route by it
 * (`isAutomationHostedOnExecutionTemplate`): a bookkeeping field another
 * writer malformed fails `AutomationStateSchema` as a whole, and must not
 * read a template copy as a local one.
 */
export const AutomationStateTemplateMarkSchema = AutomationStateSchema.pick({
  hostedOnExecutionTemplate: true,
});

/**
 * One queued run report as persisted: only the fields the queue itself orders
 * and settles by. Fields and values a newer daemon wrote survive every
 * rewrite of the queue; whether this version can send the report is decided
 * separately, against the request schema.
 */
export const PendingRunReportSchema = z
  .object({
    runId: z.string(),
    status: z.string(),
    completedAt: z.number(),
  })
  .passthrough();

export type PendingRunReport = z.infer<typeof PendingRunReportSchema>;

/** Whether a recorded or overriding verdict is one this build knows. */
export function isAutomationRunOutcomeStatus(
  value: string
): value is AutomationRunOutcomeStatus {
  return AutomationRunOutcomeStatusSchema.options.some(
    (status) => status === value
  );
}

/**
 * A user's correction of one run's outcome (see `override` on the record):
 * the shared field contract (`@factory/common/automations`, which the
 * backend's mirror of this file derives from too) persisted with
 * passthrough, so a field a newer daemon added survives this daemon's
 * rewrites of the file. Readers narrow `status` with
 * `isAutomationRunOutcomeStatus` and ignore what they do not know. Types
 * composed from the override start from `AutomationRunOutcomeOverrideFields`:
 * under the passthrough index signature, `Omit` and `keyof` lose the
 * declared fields.
 */
const AutomationRunOutcomeOverrideSchema =
  AutomationRunOutcomeOverrideFieldsSchema.passthrough();

export type AutomationRunOutcomeOverride = z.infer<
  typeof AutomationRunOutcomeOverrideSchema
>;

/**
 * One terminal run outcome, keyed by the run's droid session id. Persisted at
 * `<automationPath>/memory/runs.json` (AUTOMATION_RUN_RECORDS_FILE) by the
 * daemon's run-outcome writers (AutomationSyncService), newest first and
 * capped, so run history can render real per-run statuses instead of
 * defaulting every settled session to success. The agent never writes this
 * file.
 */
const AutomationRunOutcomeRecordSchema = z
  .object({
    sessionId: z.string(),
    /**
     * Set only for a shared-session run (an automation with
     * `targetSessionId`), which is delivered into a session it shares with
     * every other run and with the user. Such a record is keyed by this id
     * instead of `sessionId`.
     */
    runId: z.string().optional(),
    /** ISO timestamp a shared-session run started; see `runId`. */
    startedAt: z.string().optional(),
    /**
     * Absent while a run is still in flight: a model fallback is recorded at
     * spawn time, before any outcome exists. Readers already treat a missing
     * status as the legacy settled-implies-success default.
     */
    status: AutomationRunOutcomeStatusSchema.optional(),
    /** ISO timestamp the terminal outcome was recorded. */
    completedAt: z.string().optional(),
    /** Machine-readable classification (AutomationRunFailureReason). */
    failureReason: z.string().optional(),
    /** Human-readable failure detail, e.g. the final agent error message. */
    errorMessage: z.string().optional(),
    /**
     * The daemon's live verdict: did the run's session produce at least one
     * assistant message? Observed from in-session CREATE_MESSAGE
     * notifications, never from persisted chat messages (which can lag or
     * never land for real, working runs). Absent on records from daemons
     * that predate the field.
     */
    hadAssistantResponse: z.boolean().optional(),
    /**
     * Set when the run's configured model did not resolve on this machine and
     * it ran on the default instead. Written at spawn time, independent of how
     * the run ends.
     */
    modelFallback: AutomationModelFallbackSchema.optional(),
    /**
     * A user's correction of the run's outcome, kept NEXT TO the recorded
     * one: `status`, `failureReason`, and `errorMessage` above are never
     * rewritten, because alerts, the consecutive-failure pause, and
     * reliability metrics read the real outcome. Run history and the memory
     * tools read the effective outcome through `getEffectiveRunOutcome`.
     * Set only on a run that has a terminal `status`; written by
     * `setRunOutcomeOverride`, never by a run.
     */
    override: AutomationRunOutcomeOverrideSchema.optional(),
    /**
     * The backend's revision of the override this record projects, when the
     * change went through the backend first (an automation with a cloud
     * record): every set or clear there bumps it, and a projection older
     * than the one kept here is skipped, so two corrections that cross in
     * flight settle on the backend's later one. Kept through a clear, so a
     * stale set cannot bring a cleared override back.
     */
    overrideRevision: z.number().int().positive().optional(),
  })
  .passthrough();

export type AutomationRunOutcomeRecord = z.infer<
  typeof AutomationRunOutcomeRecordSchema
>;

export const AutomationRunOutcomeFileSchema = z.array(
  AutomationRunOutcomeRecordSchema
);

/** A sync response body read as sent, to count the entries the contract skipped. */
export const RawAutomationSyncResponseSchema = z.record(z.unknown());

/**
 * One run session marker as persisted at
 * `<home>/<factory dir>/run-session-state/<sessionId>.json` (see
 * `InFlightRunSessionMarkerRecord`). The enum-valued fields read as strings
 * so a marker written by a newer daemon is kept for it, not dropped, and
 * fields this version does not know pass through, so the restart sweep's
 * rewrite of a marker (`markRunSessionInterrupted`) keeps what that daemon
 * wrote for its own retry.
 */
export const InFlightRunSessionMarkerSchema: z.ZodType<InFlightRunSessionMarkerRecord> =
  z
    .object({
      sessionId: z.string(),
      automationId: z.string(),
      automationPath: z.string(),
      automationUuid: z.string(),
      // Unconstrained on read (persisted data); `isRunSessionMarkerOwnerAlive`
      // treats anything but a positive integer as no writer.
      pid: z.number().optional(),
      organizationId: z.string().optional(),
      executionLocation: z.string(),
      triggerSource: z.string(),
      // Passes unknown keys through as the marker does: the sweep's stamp
      // rewrites the lineage a newer daemon wrote, field for field.
      chainSource: z
        .object({ sourceAutomationId: z.string(), sourceRunId: z.string() })
        .passthrough()
        .optional(),
      reservationId: z.string().optional(),
      startedAt: z.string(),
      interruptedAt: z.string().optional(),
    })
    .passthrough();

/**
 * A `runs.json` entry read only as far as its key (see
 * `automationRunRecordKey`), for a reader that selects records by run and
 * sends them on as written: the rest of the record passes through
 * unexamined, so a field a newer daemon writes travels with it.
 */
export const AutomationRunRecordKeySchema =
  AutomationRunOutcomeRecordSchema.pick({
    sessionId: true,
    runId: true,
  }).passthrough();
