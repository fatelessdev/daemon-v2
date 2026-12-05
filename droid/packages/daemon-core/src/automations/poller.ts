/**
 * Due-run polling loop for automated execution dispatch.
 *
 * The poller periodically checks for automations that are due to run
 * and dispatches them for execution. It tracks dispatched runs to prevent
 * duplicate triggering within the same due window.
 *
 * Key behaviors:
 * - Polls at configurable intervals (default: 10 seconds)
 * - Skips paused automations
 * - Prevents duplicate dispatch within the same scheduled time slot
 * - Updates run history and status on dispatch
 * - Dispatches due automations SEQUENTIALLY (not parallel) to ensure
 *   dispatch tracking consistency
 * - Scans round-robin: each cycle resumes after the last automation that
 *   consumed dispatch budget, or at the start when there is none, so
 *   continuously due automations cannot starve later ones under the caps
 */

import * as fs from 'fs';

import {
  AutomationDegradedReason,
  AutomationEventType,
  AutomationRunStatus,
  AutomationSkippedReason,
  AutomationStatus,
} from '@factory/common/api/v0/automations';
import { AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE } from '@factory/common/automations';
import { DroidClientError, TimeoutError } from '@factory/droid-sdk';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import {
  InternalErrorDataSchema,
  JsonRpcInternalErrorReason,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  buildAutomationRunLabels,
  getAutomationRunFailureDetail,
  getAutomationWorkstreamId,
} from '@factory/utils/automations';
import { isErrnoException, isHostResourceErrno } from '@factory/utils/errors';

import { readSessionLimitRefusal } from '../droid/droid-registry';
import { readAutomationState, writeAutomationState } from './automation-state';
import { backfillAutomationState } from './backfillAutomationState';
import {
  getPendingRetries,
  listAutomations,
  processRetry,
  runAutomationForScheduler,
} from './control-plane';
import { computeNextRun, scheduleMatchesNow } from './schedule';

import type {
  AutomationDispatchFailureReason,
  PollerAutomationEvent,
  PollerCatchUpContext,
  PollerCheckResult,
  PollerDispatchResult,
  PollerOptions,
} from './types';
import type { AutomationRuntimeState } from '@factory/common/automations';

/**
 * Compute catch-up dispatch timing (AUT-1537) for a run about to be
 * dispatched. On-time runs (`matchesNow`) have no catch-up: the scheduled slot
 * is the current minute. Otherwise the run is a catch-up for the first slot
 * due after `anchor` (the last run, or the automation's creation time), and
 * `missedSlots` counts the additional scheduled slots that also came due before
 * `now` and were never run. The slot walk is bounded so a per-minute schedule
 * over a long outage cannot spin; `missedSlots` is omitted past the bound.
 */
export function computeCatchUpContext(
  schedule: Parameters<typeof computeNextRun>[0],
  anchor: Date | null,
  now: Date,
  matchesNow: boolean
): Omit<PollerCatchUpContext, 'sessionId'> | null {
  if (matchesNow) {
    const scheduledFor = Math.floor(now.getTime() / 60_000) * 60_000;
    return {
      scheduledFor,
      dispatchLagMs: Math.max(0, now.getTime() - scheduledFor),
      catchUp: false,
      missedSlots: 0,
    };
  }
  if (!anchor) {
    return null;
  }
  const firstDue = computeNextRun(schedule, anchor);
  if (!firstDue || firstDue >= now) {
    return null;
  }
  const scheduledFor = firstDue.getTime();
  const MAX_MISSED_SLOTS = 1000;
  let missedSlots = 0;
  let cursor = firstDue;
  for (let i = 0; i < MAX_MISSED_SLOTS; i++) {
    const next = computeNextRun(schedule, cursor);
    if (!next || next >= now) {
      break;
    }
    missedSlots++;
    cursor = next;
  }
  return {
    scheduledFor,
    dispatchLagMs: Math.max(0, now.getTime() - scheduledFor),
    catchUp: true,
    ...(missedSlots < MAX_MISSED_SLOTS ? { missedSlots } : {}),
  };
}

/**
 * Whether a daemon of this machine type runs the local automation scheduler.
 * Factory-provisioned machines get their scheduled runs from the cloud.
 */
export function runsLocalAutomationSchedules(
  machineType: MachineType | undefined
): boolean {
  return machineType === MachineType.Local;
}

// =============================================================================
// Constants
// =============================================================================

/**
 * Default cadence for checking for due runs (10 seconds). A due run can
 * still be deferred past a check.
 */
const DEFAULT_POLL_INTERVAL_MS = 10_000;

/** Minimum allowed polling interval in milliseconds (1 second) */
const MIN_POLL_INTERVAL_MS = 1_000;

/**
 * Default maximum dispatches per check cycle. Restart catch-up can make many
 * automations due at once (every missed automation fires in the same cycle);
 * capping per-cycle dispatches drains them across polls instead of launching
 * them simultaneously and rate-limiting each other.
 */
const DEFAULT_MAX_DISPATCHES_PER_CYCLE = 2;

/** Default cap on automation run sessions in flight at once. */
const DEFAULT_MAX_CONCURRENT_RUNS = 3;

/**
 * How long the first cycle waits for the backend's entitlement answer before
 * treating the org as enabled. The sync route answers in well under
 * a second, so this only bounds a slow or unreachable route; holding longer
 * would stall every scheduled run on a whitelisted org, and the poller cannot
 * see a fresh answer sooner than its next interval anyway.
 */
const DEFAULT_INITIAL_ENTITLEMENT_WAIT_MS = 5_000;

/** Poll cadence while waiting for the entitlement answer. */
const ENTITLEMENT_WAIT_POLL_MS = 250;

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Check if an automation was already dispatched in the same calendar minute.
 *
 * Cron schedules have minute-level granularity, so we only need to prevent
 * duplicate dispatch within the same minute. This allows automations with
 * `* * * * *` to fire every minute without a fixed grace period blocking them.
 */
function wasDispatchedThisMinute(
  lastDispatchedAt: Date | undefined,
  now: Date
): boolean {
  if (!lastDispatchedAt) {
    return false;
  }

  return (
    lastDispatchedAt.getFullYear() === now.getFullYear() &&
    lastDispatchedAt.getMonth() === now.getMonth() &&
    lastDispatchedAt.getDate() === now.getDate() &&
    lastDispatchedAt.getHours() === now.getHours() &&
    lastDispatchedAt.getMinutes() === now.getMinutes()
  );
}

/**
 * Check if a dispatch attempt at `lastDispatchedAt` still covers `now`: the
 * schedule's next occurrence after that attempt has not arrived yet.
 *
 * The persisted `lastRunAt` anchor normally settles this, but its write can
 * fail (full or read-only disk, AUT-2752); the stale anchor then reads as a
 * missed run on every poll, and without this check the attempt that just
 * failed is repeated every poll interval until the disk recovers. Falls back
 * to the same-minute check when the schedule has no computable next
 * occurrence.
 */
function attemptCoversSlot(
  schedule: Parameters<typeof computeNextRun>[0],
  lastDispatchedAt: Date | undefined,
  now: Date
): boolean {
  if (!lastDispatchedAt) {
    return false;
  }
  const nextAfterAttempt = computeNextRun(schedule, lastDispatchedAt);
  return nextAfterAttempt
    ? nextAfterAttempt > now
    : wasDispatchedThisMinute(lastDispatchedAt, now);
}

/**
 * Known dispatch error messages that mean the automation's on-disk files are
 * gone or unusable: the folder vanished/renamed between the poll listing and
 * dispatch, or HEARTBEAT.md carries no prompt body. Exact matches against the
 * `MetaError` messages thrown by `dispatchAutomationRun` — never derived from
 * user-generated content.
 */
const AUTOMATION_FILES_MISSING_MESSAGES = new Set([
  'Automation not found or invalid',
  'Automation HEARTBEAT.md has no prompt content',
]);

/**
 * Classify a thrown dispatch into its bounded failure reason (AUT-2061).
 * Splits the user-environment slice out of `dispatch_exception` so it can be
 * excluded from the GA reliability metric:
 *
 * - `dispatch_timed_out`: session init timed out (#20061).
 * - `daemon_session_limit`: this daemon refused the run's session because it
 *   already runs as many sessions as its limit allows.
 * - `automation_files_missing`: the user deleted/emptied the automation on
 *   disk (`ENOENT` on the HEARTBEAT.md read, or a known files-missing
 *   message). Spawn `ENOENT` (droid exec binary missing — ours, a bad
 *   update) deliberately stays in the residual: `syscall` distinguishes it.
 * - `host_resources`: the host cannot run the worker (disk full/read-only,
 *   out of memory, spawn resource exhaustion).
 * - `dispatch_exception`: the ours-by-definition residual (spawn/init/
 *   protocol defects).
 *
 * Keys off errno codes, known `MetaError` messages and the session limit
 * refusal's data only — the reason is a bounded enum and telemetry-safe; the
 * raw message flows to the run record's `errorMessage` alone.
 */
export function classifyDispatchExceptionReason(
  err: unknown
): Exclude<
  AutomationDispatchFailureReason,
  'dispatch_skipped' | 'dispatch_failed'
> {
  if (err instanceof TimeoutError) {
    return 'dispatch_timed_out';
  }
  if (readSessionLimitRefusal(err)) {
    return 'daemon_session_limit';
  }
  // Async spawn failures (Unix `ENOMEM`/`EAGAIN` etc.) surface through the
  // child's `error` event and reach us wrapped: `ManagedProcessImpl` stores
  // the errno error as `ConnectionError` metadata. Classify the wrapper, its
  // `cause`, and the wrapped spawn error so a real host-resource exhaustion
  // does not hide in the residual.
  const candidates: unknown[] = [err];
  if (err instanceof Error && err.cause !== undefined) {
    candidates.push(err.cause);
  }
  if (err instanceof DroidClientError && err.metadata?.error !== undefined) {
    candidates.push(err.metadata.error);
  }
  for (const candidate of candidates) {
    // Only a real `Error` counts: a plain object carrying `code` is not
    // evidence of a host or file problem, and misreading one would hide a
    // defect in a GA-excluded reason.
    if (!(candidate instanceof Error) || !isErrnoException(candidate)) {
      continue;
    }
    const { code, syscall } = candidate;
    const isSpawnError =
      typeof syscall === 'string' && syscall.includes('spawn');
    if (code === 'ENOENT' && !isSpawnError) {
      return 'automation_files_missing';
    }
    if (isHostResourceErrno(candidate)) {
      return 'host_resources';
    }
  }
  // A host-resource failure inside the exec worker (disk full while it writes
  // the session file during `initialize_session`) crosses the JSON-RPC
  // boundary only as the error response's `data.reason`, kept as
  // `ProtocolError` metadata. The worker sends a reason for host-resource
  // errnos alone, so a worker-side `ENOENT` stays in the residual.
  const workerError = InternalErrorDataSchema.safeParse(
    err instanceof DroidClientError ? err.metadata?.data : undefined
  ).data;
  if (
    workerError?.reason === JsonRpcInternalErrorReason.HostResourcesExhausted
  ) {
    return 'host_resources';
  }
  if (
    err instanceof Error &&
    AUTOMATION_FILES_MISSING_MESSAGES.has(err.message)
  ) {
    return 'automation_files_missing';
  }
  return 'dispatch_exception';
}

// =============================================================================
// DueRunPoller Class
// =============================================================================

/**
 * Polling loop for checking and dispatching due automation runs.
 */
export class DueRunPoller {
  private readonly basePath: string;

  private readonly pollIntervalMs: number;

  private readonly maxDispatchesPerCycle: number;

  private readonly maxConcurrentRuns: number;

  private readonly getActiveAutomationRuns: NonNullable<
    PollerOptions['getActiveAutomationRuns']
  > | null;

  private readonly isDispatchWithheldByBackend?: PollerOptions['isDispatchWithheldByBackend'];

  private readonly isOwnedByAnotherHost?: PollerOptions['isOwnedByAnotherHost'];

  /** Ids whose skip as another machine's has been logged since they became so. */
  private readonly ownedElsewhereSkipsLogged = new Set<string>();

  private readonly isAwaitingOwnershipAnswer?: PollerOptions['isAwaitingOwnershipAnswer'];

  private readonly onScheduledRunApproaching?: PollerOptions['onScheduledRunApproaching'];

  private readonly isAutomationsProductEnabled?: PollerOptions['isAutomationsProductEnabled'];

  private readonly initialEntitlementWaitMs: number;

  /**
   * Whether the one-time bounded wait for the backend's first entitlement
   * answer has already run. It happens only on the first cycle that sees an
   * unknown status, so a sync route that never answers does not stall every
   * later cycle. See `resolveAutomationsEnabled`.
   */
  private entitlementWaitConsumed = false;

  private readonly getResumeSettleRemainingMs?: PollerOptions['getResumeSettleRemainingMs'];

  private readonly probeForDarkWake?: PollerOptions['probeForDarkWake'];

  private readonly onDispatch?: (result: PollerDispatchResult) => void;

  private readonly onError?: (automationId: string, error: Error) => void;

  private readonly onCheckComplete?: (result: PollerCheckResult) => void;

  private readonly dispatchFn?: (
    automationId: string
  ) => Promise<{ sessionId: string } | null>;

  private readonly recordDispatchFailure?: PollerOptions['recordDispatchFailure'];

  private readonly recordEvent?: (
    automationId: string,
    event: PollerAutomationEvent
  ) => Promise<void>;

  private readonly recordCatchUpContext?: (
    automationId: string,
    context: PollerCatchUpContext
  ) => Promise<void>;

  private intervalId: ReturnType<typeof setInterval> | null = null;

  private running = false;

  private immediateCheckRequested = false;

  private activeCheckPromise: Promise<PollerCheckResult> | null = null;

  /**
   * Map of automation ID -> last dispatched timestamp.
   * Used to prevent duplicate dispatch within the same due window: the same
   * cron minute, and the whole cron slot when the persisted `lastRunAt`
   * anchor could not be written (AUT-2752).
   */
  private lastDispatched: Map<string, Date> = new Map();

  /**
   * Last automation that consumed dispatch budget, including a skipped
   * dispatch. The next cycle's scan starts after it, or from the beginning
   * when it is unset or no longer listed; inspecting or deferring an
   * automation never moves it.
   */
  private lastAttemptedAutomationId?: string;

  /**
   * Whether the "not enabled for this organization" notice has been logged
   * since the org last read as enabled. Once per stretch, not per cycle: the
   * condition holds until the org is whitelisted and the hourly sync hears it.
   */
  private automationsDisabledNoticeLogged = false;

  constructor(options: PollerOptions) {
    this.basePath = options.basePath;
    this.pollIntervalMs = Math.max(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      MIN_POLL_INTERVAL_MS
    );
    this.maxDispatchesPerCycle = Math.max(
      options.maxDispatchesPerCycle ?? DEFAULT_MAX_DISPATCHES_PER_CYCLE,
      1
    );
    this.maxConcurrentRuns = Math.max(
      options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS,
      1
    );
    this.getActiveAutomationRuns = options.getActiveAutomationRuns ?? null;
    this.isDispatchWithheldByBackend = options.isDispatchWithheldByBackend;
    this.isOwnedByAnotherHost = options.isOwnedByAnotherHost;
    this.isAwaitingOwnershipAnswer = options.isAwaitingOwnershipAnswer;
    this.onScheduledRunApproaching = options.onScheduledRunApproaching;
    this.isAutomationsProductEnabled = options.isAutomationsProductEnabled;
    this.initialEntitlementWaitMs =
      options.initialAutomationsEntitlementWaitMs ??
      DEFAULT_INITIAL_ENTITLEMENT_WAIT_MS;
    this.getResumeSettleRemainingMs = options.getResumeSettleRemainingMs;
    this.probeForDarkWake = options.probeForDarkWake;
    this.dispatchFn = options.dispatchFn;
    this.recordDispatchFailure = options.recordDispatchFailure;
    this.recordEvent = options.recordEvent;
    this.recordCatchUpContext = options.recordCatchUpContext;
    this.onDispatch = options.onDispatch;
    this.onError = options.onError;
    this.onCheckComplete = options.onCheckComplete;
  }

  /**
   * Start the polling loop and immediately check for already-due work.
   *
   * Calling start() when already running is a no-op (idempotent).
   */
  start(): void {
    if (this.running) {
      return;
    }

    this.running = true;
    logInfo('[Automation] Starting due-run poller', {
      pollIntervalMs: this.pollIntervalMs,
      path: this.basePath,
    });

    this.requestImmediateCheck();
    this.intervalId = setInterval(() => {
      this.requestImmediateCheck();
    }, this.pollIntervalMs);
  }

  /**
   * Stop the polling loop.
   *
   * Calling stop() when already stopped is a no-op (idempotent).
   */
  async stop(): Promise<void> {
    if (this.running) {
      this.running = false;
      this.immediateCheckRequested = false;

      if (this.intervalId) {
        clearInterval(this.intervalId);
        this.intervalId = null;
      }

      logInfo('[Automation] Stopped due-run poller');
    }

    await this.activeCheckPromise;
  }

  /**
   * Requests a check after startup, authentication, or an interval wakeup.
   *
   * Requests while stopped are ignored; concurrent wakeups coalesce into one
   * follow-up after the active check finishes.
   */
  requestImmediateCheck(): void {
    if (!this.running) {
      return;
    }

    this.immediateCheckRequested = true;
    if (this.activeCheckPromise) {
      return;
    }

    this.immediateCheckRequested = false;
    void this.checkDueAutomations({ requireRunning: true });
  }

  /**
   * Check if the poller is currently running.
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Get the configured poll interval in milliseconds.
   */
  getPollIntervalMs(): number {
    return this.pollIntervalMs;
  }

  /**
   * Get the last dispatched time for an automation.
   */
  getLastDispatchedTime(automationId: string): Date | undefined {
    return this.lastDispatched.get(automationId);
  }

  /**
   * Clear dispatch tracking for a specific automation.
   *
   * This allows the automation to be dispatched again even if it was
   * recently dispatched (useful for manual re-runs or testing).
   */
  clearDispatchTracking(automationId: string): void {
    this.lastDispatched.delete(automationId);
  }

  /**
   * Clear all dispatch tracking data.
   */
  clearAllDispatchTracking(): void {
    this.lastDispatched.clear();
  }

  /**
   * Check all automations for due runs and dispatch them.
   *
   * This is the core polling function that:
   * 1. Processes any pending retries that are due
   * 2. Lists all active automations
   * 3. Checks each for due status
   * 4. Skips paused or recently dispatched automations
   * 5. Dispatches due automations sequentially
   * 6. Updates tracking to prevent duplicates
   *
   * DISPATCH STRATEGY: Sequential (not parallel)
   * Automations are dispatched one at a time to ensure:
   * - Proper tracking of dispatch times (lastDispatched map updates)
   * - No race conditions between dispatch tracking and duplicate prevention
   *
   * SCAN ORDER: Round-robin. Each cycle resumes after the last automation that
   * consumed dispatch budget (`lastAttemptedAutomationId`), or at the start
   * when there is none, so continuously due automations cannot starve later
   * ones under the dispatch caps.
   *
   * @returns Result of the check cycle
   */
  async checkDueAutomations({
    requireRunning = false,
  }: { requireRunning?: boolean } = {}): Promise<PollerCheckResult> {
    if (this.activeCheckPromise) {
      const now = new Date();
      return {
        checkedCount: 0,
        dispatchedCount: 0,
        skippedCount: 0,
        dispatches: [],
        timestamp: now,
      };
    }

    const checkPromise = this.performCheckDueAutomations({ requireRunning });
    this.activeCheckPromise = checkPromise;
    try {
      return await checkPromise;
    } finally {
      if (this.activeCheckPromise === checkPromise) {
        this.activeCheckPromise = null;
      }
      if (this.running && this.immediateCheckRequested) {
        this.requestImmediateCheck();
      }
    }
  }

  /**
   * Decide whether the org has the Automations product for this cycle.
   *
   * With no injected check the org counts as enabled. Otherwise the sync
   * service answers, and it reports `undefined` until its first sync
   * settles. That window is real: `AutomationSyncService.start()` launches
   * the first sync fire-and-forget while this poller's own first check runs,
   * so dispatching right away could produce a run whose outcome a backend
   * that withholds the org then cannot attribute. Wait out that window,
   * bounded by `initialAutomationsEntitlementWaitMs`, once per process.
   *
   * If the backend still has not answered when the bound expires (a slow or
   * unreachable sync route), treat the org as enabled rather than holding
   * again: the withheld set still covers the org once any sync succeeds. The
   * wait runs at most once, so a route that never answers cannot stall every
   * later cycle, and the poller cannot see a fresh answer before its next
   * interval anyway.
   */
  private async resolveAutomationsEnabled(): Promise<boolean> {
    const provider = this.isAutomationsProductEnabled;
    if (!provider) {
      return true;
    }
    const first = provider();
    if (first !== undefined) {
      this.entitlementWaitConsumed = true;
      return first;
    }
    if (this.entitlementWaitConsumed) {
      return true;
    }
    this.entitlementWaitConsumed = true;

    let value: boolean | undefined = first;
    const deadline = Date.now() + this.initialEntitlementWaitMs;
    while (value === undefined && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ENTITLEMENT_WAIT_POLL_MS);
      });
      value = provider();
    }
    return value ?? true;
  }

  private async performCheckDueAutomations({
    requireRunning,
  }: {
    requireRunning: boolean;
  }): Promise<PollerCheckResult> {
    const now = new Date();
    const result: PollerCheckResult = {
      checkedCount: 0,
      dispatchedCount: 0,
      skippedCount: 0,
      dispatches: [],
      timestamp: now,
    };

    if (requireRunning && !this.running) {
      return result;
    }

    try {
      // A machine that just woke may be in a macOS dark wake and asleep
      // again within seconds; a run dispatched now would freeze mid-request
      // and fail on the next wake. Defer the entire cycle, retries
      // included. Like the dispatch-cap deferral below this writes no
      // `lastRunAt` / `lastDispatched`, so every due automation stays due
      // and the catch-up path dispatches it once the host has stayed up.
      if (this.deferWhileHostUnsettled('cycle')) {
        return result;
      }

      // Read once per cycle so retries and dispatches agree. A backend that
      // withholds the org mints no cloud record for it, so a run dispatched
      // here could report no outcome: it would neither be attributed, alert
      // its owner, nor auto-pause. Nothing is dispatched instead, and no
      // `lastRunAt` / `lastDispatched` is written, so the automations stay
      // due and catch up once a later sync stops withholding the org.
      const automationsEnabled = await this.resolveAutomationsEnabled();
      if (automationsEnabled) {
        this.automationsDisabledNoticeLogged = false;
        // Process pending retries first
        await this.processPendingRetries({ requireRunning });
        if (requireRunning && !this.running) {
          return result;
        }
      }

      // List all automations
      const listResponse = await listAutomations(this.basePath);
      if (requireRunning && !this.running) {
        return result;
      }

      if (!listResponse.success) {
        logWarn('[Automation] Poller failed to list automations', {
          errorMessage: listResponse.error?.message,
        });
        return result;
      }

      const automations = listResponse.automations;
      result.checkedCount = automations.length;

      if (!automationsEnabled) {
        result.skippedCount = automations.length;
        if (automations.length > 0 && !this.automationsDisabledNoticeLogged) {
          this.automationsDisabledNoticeLogged = true;
          logInfo(
            '[Automation] Automations are not enabled for this organization; poller does not dispatch scheduled runs',
            { skippedCount: automations.length }
          );
        }
        this.onCheckComplete?.(result);
        return result;
      }

      // Prune dispatch-tracking entries for automations that no longer
      // exist on disk so the map can't grow without bound across long
      // daemon uptimes (deletes, slug renames, repo cleanups).
      const knownIds = new Set(automations.map((a) => a.id));
      for (const trackedId of this.lastDispatched.keys()) {
        if (!knownIds.has(trackedId)) {
          this.lastDispatched.delete(trackedId);
        }
      }

      // Dispatch caps shared by every automation in this cycle: at most
      // maxDispatchesPerCycle new sessions per poll, and never more than
      // maxConcurrentRuns automation sessions in flight (already-running
      // ones count against the budget). Deferred automations stay due and
      // drain on subsequent polls via the catch-up path.
      const activeRuns = this.getActiveAutomationRuns?.() ?? null;
      const cycle = {
        runningCount:
          activeRuns?.length ??
          automations.filter((automation) => automation.isRunning).length,
        dispatchedCount: 0,
      };

      const startIndex =
        automations.findIndex(
          (automation) => automation.id === this.lastAttemptedAutomationId
        ) + 1;
      // Resume after the last budget-consuming attempt (lastAttemptedAutomationId).
      const orderedAutomations = [
        ...automations.slice(startIndex),
        ...automations.slice(0, startIndex),
      ];
      for (const automation of orderedAutomations) {
        if (requireRunning && !this.running) {
          return result;
        }

        const dispatchResult = await this.processAutomation(
          automation,
          now,
          cycle,
          { requireRunning }
        );
        if (dispatchResult) {
          result.dispatches.push(dispatchResult);
          if (dispatchResult.success) {
            result.dispatchedCount++;
          } else {
            // Dispatch was attempted but failed
            result.skippedCount++;
          }
        } else {
          // Automation was skipped (paused, not due, or recently dispatched)
          result.skippedCount++;
        }
      }

      // After this cycle's dispatches, so the early sync (which wipes the
      // files of automations deleted elsewhere) cannot race them.
      if (
        this.onScheduledRunApproaching &&
        this.hasRunDueByNextCheck(automations, now)
      ) {
        this.onScheduledRunApproaching();
      }

      // Most checks find nothing due, on every local daemon, so the summary
      // is written only for a check that attempted a dispatch.
      if (result.dispatches.length > 0) {
        logInfo('[Automation] Poller check complete', {
          processedCount: result.checkedCount,
          updatedCount: result.dispatchedCount,
          skippedCount: result.skippedCount,
        });
      }

      // Invoke callback if provided
      this.onCheckComplete?.(result);
    } catch (err) {
      logException(err, '[Automation] Poller error during check cycle');
    }

    return result;
  }

  /**
   * Whether an automation this poller would dispatch is next scheduled
   * within one poll interval of `now`, i.e. the next check runs it.
   */
  private hasRunDueByNextCheck(
    automations: readonly AutomationRuntimeState[],
    now: Date
  ): boolean {
    const horizonMs = now.getTime() + this.pollIntervalMs;
    return automations.some(({ id, status, config }) => {
      if (
        status === AutomationStatus.Paused ||
        this.isDispatchWithheldByBackend?.(config.id ?? id)
      ) {
        return false;
      }
      const nextRun = computeNextRun(config.schedule, now);
      return nextRun !== null && nextRun.getTime() <= horizonMs;
    });
  }

  /**
   * Whether the host is inside its settle window: it just resumed from
   * suspend, or the kernel recently reported a dark wake, and it has not yet
   * stayed awake long enough to trust. Logs the remaining window; during a
   * chain of dark wakes it stays pinned near the full value because each
   * probe tick re-arms it, and the sync service's `Host is in a dark wake`
   * line from the same minute names the source.
   */
  private deferWhileHostUnsettled(
    stage: 'cycle' | 'retry' | 'dispatch',
    automationId?: string
  ): boolean {
    const remainingMs = this.getResumeSettleRemainingMs?.() ?? 0;
    if (remainingMs <= 0) {
      return false;
    }
    logInfo(
      '[Automation] Poller deferring because host just resumed from suspend',
      {
        stage,
        durationMs: remainingMs,
        ...(automationId ? { automationId } : {}),
      }
    );
    return true;
  }

  /**
   * The kernel's answer, on top of the timer above: a dark wake in a chain
   * of short sleeps leaves no probe gap, so only the OS can tell that the
   * host is about to sleep again. Same transient deferral: nothing is
   * written, the run stays due.
   */
  private async deferWhileHostInDarkWake(
    stage: 'retry' | 'dispatch',
    automationId?: string
  ): Promise<boolean> {
    if (!(await this.probeForDarkWake?.())) {
      return false;
    }
    logInfo('[Automation] Poller deferring because host is in a dark wake', {
      stage,
      ...(automationId ? { automationId } : {}),
    });
    return true;
  }

  /**
   * Process any pending retries that are due for execution.
   *
   * This is called at the start of each check cycle to ensure
   * retries are processed promptly.
   */
  private async processPendingRetries({
    requireRunning = false,
  }: { requireRunning?: boolean } = {}): Promise<void> {
    try {
      const pendingRetries = await getPendingRetries(this.basePath);

      for (const retryInfo of pendingRetries) {
        if (requireRunning && !this.running) {
          return;
        }
        // The host can go to sleep while an earlier retry in this loop is
        // in flight; a retry started in the wake that follows would freeze
        // the same way.
        if (
          this.deferWhileHostUnsettled('retry') ||
          (await this.deferWhileHostInDarkWake('retry'))
        ) {
          return;
        }

        const { automationId, originalRunId } = retryInfo;

        logInfo('[Automation] Poller processing pending retry', {
          automationId,
          runId: originalRunId,
        });

        try {
          const retryResult = await processRetry(
            { automationId, originalRunId },
            this.basePath
          );

          if (retryResult.success) {
            logInfo('[Automation] Poller retry succeeded', {
              automationId,
              runId: retryResult.run?.runId,
            });
          } else if (retryResult.markedDegraded) {
            logWarn(
              '[Automation] Poller retry failed, automation marked degraded',
              {
                automationId,
                errorMessage: retryResult.error?.message,
              }
            );
            await this.emitDegradedEvent(automationId);
          } else {
            // Non-degrading failure (automation not found / internal error):
            // the status did not transition to Degraded, so emitting a degraded
            // event here would inflate analytics with a phantom event.
            logWarn(
              '[Automation] Poller retry did not complete (not degraded)',
              {
                automationId,
                errorMessage: retryResult.error?.message,
              }
            );
          }
        } catch (err) {
          logException(err, '[Automation] Poller error processing retry', {
            automationId,
          });
        }
      }
    } catch (err) {
      logException(err, '[Automation] Poller error getting pending retries');
    }
  }

  /**
   * Process a single automation to determine if it should be dispatched.
   *
   * @param automation - The automation to process
   * @param now - Current time
   * @param cycle - Mutable per-cycle dispatch budget shared across automations
   * @returns Dispatch result if dispatched, null if skipped
   */
  private async processAutomation(
    automation: AutomationRuntimeState,
    now: Date,
    cycle: { runningCount: number; dispatchedCount: number },
    { requireRunning = false }: { requireRunning?: boolean } = {}
  ): Promise<PollerDispatchResult | null> {
    const { id, status, config, path: automationPath } = automation;

    if (status === AutomationStatus.Paused) {
      return null;
    }

    // Workstream-linked prompts shell out to `droid sf`, which falls through
    // to the interactive TUI and hangs each run until timeout.
    if (getAutomationWorkstreamId(config)) {
      logInfo('[Automation] Poller skipping workstream-linked automation', {
        automationId: id,
      });
      return null;
    }

    // The sync service's answers are keyed by the id it reports (the durable
    // UUID when state.json has one), not the directory slug.
    const syncedId = config.id ?? id;

    // The last sync that carried it answered that another machine owns it,
    // which runs it instead. Stays due, like the gate below, until a later
    // sync releases it. A machine holding a copy holds it for good, so the
    // skip is logged when it starts rather than on every check.
    if (this.isOwnedByAnotherHost?.(syncedId)) {
      if (!this.ownedElsewhereSkipsLogged.has(syncedId)) {
        this.ownedElsewhereSkipsLogged.add(syncedId);
        logInfo(
          '[Automation] Poller skipping automation another machine owns',
          { automationId: id }
        );
      }
      return null;
    }
    this.ownedElsewhereSkipsLogged.delete(syncedId);

    // Per-automation form of the cycle-level gate above: the backend
    // withheld this automation's cloud record on the last sync (org without
    // the product), so a run could report no outcome. Stays due, like the
    // cycle gate, until a later sync stops withholding it.
    if (this.isDispatchWithheldByBackend?.(syncedId)) {
      logInfo('[Automation] Poller skipping automation withheld by backend', {
        automationId: id,
      });
      return null;
    }

    let state = readAutomationState(automationPath);

    // Check if schedule matches the current minute
    const matchesNow = scheduleMatchesNow(config.schedule, now);

    // Anchor used both to decide catch-up and, on dispatch, to report the
    // catch-up timing (AUT-1537). Set in the !matchesNow branch below.
    let catchUpAnchor: Date | null = null;

    if (!matchesNow) {
      // Check for missed runs that need catch-up
      // If no state.json exists, try to backfill from session history.
      // Prefer the resolved UUID (config.id, set by ensureAutomationId);
      // fall back to the directory slug when config.id is missing.
      // backfillAutomationState also reads HEARTBEAT.md as a tertiary source.
      if (!state) {
        state = await backfillAutomationState(config.id ?? id, automationPath);
      }

      // Determine the anchor time for catch-up:
      // 1. Prefer lastRunAt from state (or backfilled from sessions)
      // 2. Fall back to the automation directory's birthtime (creation
      //    time) so a newly-created automation whose first scheduled run
      //    was missed while the daemon was down can still catch up.
      //    We use birthtime rather than mtime because loading the
      //    automation can touch mtime (e.g. ensureAutomationId writes
      //    state.json on first discovery).
      let anchor: Date | null = null;
      if (state?.lastRunAt) {
        anchor = new Date(state.lastRunAt);
      } else {
        try {
          const stats = fs.statSync(automationPath);
          // birthtime is 0 on filesystems that don't support it; fall
          // back to mtime in that rare case.
          anchor = stats.birthtimeMs > 0 ? stats.birthtime : stats.mtime;
        } catch (err) {
          logWarn(
            '[Automation] Poller failed to stat automation path for anchor',
            {
              cause: err,
              automationId: id,
            }
          );
        }
      }

      if (anchor) {
        const nextExpected = computeNextRun(config.schedule, anchor);
        if (nextExpected && nextExpected < now) {
          logInfo('[Automation] Poller detected a missed run for catch-up', {
            automationId: id,
            source: state?.lastRunAt ? 'state' : 'dirMtime',
            durationMs: now.getTime() - nextExpected.getTime(),
          });
          catchUpAnchor = anchor;
          // Fall through to dispatch catch-up run
        } else {
          return null;
        }
      } else {
        return null;
      }
    }

    // Persisted state is the cross-process/source-of-truth guard. A fresh
    // poller instance must not redispatch a run that another instance already
    // persisted in this cron minute.
    const persistedLastRunAt = state?.lastRunAt
      ? new Date(state.lastRunAt)
      : undefined;
    if (
      persistedLastRunAt &&
      !Number.isNaN(persistedLastRunAt.getTime()) &&
      wasDispatchedThisMinute(persistedLastRunAt, now)
    ) {
      return null;
    }

    // In-memory guard: this process's own attempt covers the slot until the
    // schedule's next occurrence, whether or not the lastRunAt write that
    // normally records it has completed or succeeded. Skips never set
    // lastDispatched, so they still retry on the next poll.
    if (attemptCoversSlot(config.schedule, this.lastDispatched.get(id), now)) {
      return null;
    }

    // A copy no sync has answered for may be another machine's to run, so it
    // waits for the first answer, a deferral like the cap below.
    if (this.isAwaitingOwnershipAnswer?.(syncedId)) {
      logInfo(
        '[Automation] Poller holding a due automation until a sync says which machine owns it',
        { automationId: id }
      );
      return null;
    }

    // Defer when the cycle's dispatch budget is spent. This is a transient
    // deferral, not a failure: no `lastRunAt` / `lastDispatched` is written,
    // so the automation stays due and the catch-up path dispatches it on a
    // later poll once the budget frees up.
    if (
      cycle.dispatchedCount >= this.maxDispatchesPerCycle ||
      cycle.runningCount + cycle.dispatchedCount >= this.maxConcurrentRuns
    ) {
      logInfo(
        '[Automation] Poller deferring due automation - dispatch cap reached',
        {
          automationId: id,
          updatedCount: cycle.dispatchedCount,
          activeSessions: cycle.runningCount,
        }
      );
      return null;
    }
    // Re-checked per dispatch, not just at the top of the cycle: listing,
    // backfilling and the earlier dispatches in this cycle all await, and
    // the host can sleep across any of them. Same transient deferral as
    // the cap above.
    if (
      this.deferWhileHostUnsettled('dispatch', id) ||
      (await this.deferWhileHostInDarkWake('dispatch', id))
    ) {
      return null;
    }
    cycle.dispatchedCount++;
    this.lastAttemptedAutomationId = id;

    // Dispatch the automation. We persist `lastRunAt` on every dispatch
    // *attempt* that actually reached a run attempt (not just success) so that
    // a failing run does not leave `state.lastRunAt` stale and trigger repeated
    // catch-up dispatches on every subsequent poll. A skipped dispatch (no
    // authenticated connection) is not a run attempt and must remain due so the
    // next poll can retry as soon as a connection is available.
    const dispatchResult = await this.dispatchAutomation(id, now, {
      requireRunning,
    });
    if (dispatchResult.failureReason === 'dispatch_skipped') {
      return dispatchResult;
    }
    // Missed-run detection is backend-owned (the nextExpectedRunAt watchdog):
    // the daemon no longer reports `missed_schedule` on catch-up. The
    // catch-up timing context (dispatchLagMs etc.) is still reported below
    // via recordCatchUpContext.
    try {
      const patch: Parameters<typeof writeAutomationState>[1] = {
        lastRunAt: now.toISOString(),
      };
      // On the real-session (dispatchFn) path, the dispatch-time fields
      // (runCount, lastRunId, lastRunSessionId) are seeded when the run
      // session is registered (AutomationSyncService.registerAutomationRun),
      // which every trigger source passes through. The one case registration
      // cannot see is a dispatch that failed before a session was initialized:
      // no completion hook will ever fire for it, so record the terminal
      // failure here, unless another run of the automation registered while
      // this dispatch was failing: the last-run fields are that run's now,
      // and its completion hook writes its status. In skeleton/control-plane
      // mode (no dispatchFn) executeHeartbeat maintains the run-outcome
      // fields itself.
      if (
        this.dispatchFn &&
        !dispatchResult.success &&
        readAutomationState(automationPath)?.lastRunId === state?.lastRunId
      ) {
        patch.lastRunStatus = AutomationRunStatus.Failure;
      }
      writeAutomationState(automationPath, patch);
    } catch (persistError) {
      logWarn('[Automation] Poller failed to persist automation state', {
        automationId: id,
        cause: persistError,
      });
    }

    // Report catch-up dispatch timing (AUT-1537) for the run just started.
    // Only the real-session path yields a sessionId to key the merge onto the
    // run record; the skeleton path has no exported run doc to attach it to.
    // A shared-session run's sessionId is its target session, which it shares
    // with every other run, so it has no run record of its own to key on.
    if (
      this.recordCatchUpContext &&
      dispatchResult.success &&
      dispatchResult.sessionId &&
      !config.targetSessionId
    ) {
      const context = computeCatchUpContext(
        config.schedule,
        catchUpAnchor,
        now,
        matchesNow
      );
      if (context) {
        // Best effort, off the dispatch path: the report retries a refusing
        // backend for minutes, and this loop dispatches the due automations
        // one after another, so awaiting it would hold every later one of
        // the cycle, and the cycles after it, behind that backend.
        void this.recordCatchUpContext(id, {
          sessionId: dispatchResult.sessionId,
          ...context,
        }).catch((catchUpError: unknown) => {
          logWarn('[Automation] Poller failed to record catch-up context', {
            automationId: id,
            cause: catchUpError,
          });
        });
      }
    }

    return dispatchResult;
  }

  /**
   * Emit a `degraded` automation event (AUT-1537) via the backend when a retry
   * failure flips the automation to Degraded. Best-effort and never throws: the
   * status transition is the source of truth and the event must not break the
   * poll cycle. Currently the only degradation trigger is a failed retry, so
   * the reason is always `retry_failed`.
   */
  private async emitDegradedEvent(automationId: string): Promise<void> {
    if (!this.recordEvent) {
      return;
    }
    try {
      await this.recordEvent(automationId, {
        eventType: AutomationEventType.Degraded,
        reason: AutomationDegradedReason.RetryFailed,
        executionLocation: 'local',
        triggerSource: 'scheduled',
      });
    } catch (eventError) {
      logWarn('[Automation] Poller failed to record degraded event', {
        automationId,
        cause: eventError,
      });
    }
  }

  /**
   * Dispatch a single automation run.
   *
   * Uses runAutomationForScheduler to integrate retry policy handling:
   * - On success: run completes, degraded state cleared if present
   * - On first failure: retry scheduled for ~5 minutes later
   * - On retry failure: automation marked as degraded
   *
   * @param automationId - ID of the automation to dispatch
   * @param now - Current time (used for tracking)
   * @returns Result of the dispatch attempt
   */
  private async dispatchAutomation(
    automationId: string,
    now: Date,
    { requireRunning = false }: { requireRunning?: boolean } = {}
  ): Promise<PollerDispatchResult> {
    if (requireRunning && !this.running) {
      return {
        automationId,
        success: false,
        timestamp: now,
        error: 'Poller stopped before dispatch',
        failureReason: 'dispatch_skipped',
      };
    }

    logInfo('[Automation] Poller dispatching automation', { automationId });
    const scheduledRunLabels = buildAutomationRunLabels({
      executionLocation: 'local',
      triggerSource: 'scheduled',
    });
    // An "attempt" means a run actually ran (it reached success or a terminal
    // failure), so attempted stays a clean denominator: attempted = succeeded +
    // failed. A no-connection skip is a deferral, not an attempt, and is counted
    // by AUTOMATION_RUN_SKIPPED instead. Idempotent so the catch handler can
    // safely emit without double-counting a path that already counted.
    let attemptCounted = false;
    const emitAttempted = (): void => {
      if (attemptCounted) {
        return;
      }
      attemptCounted = true;
      Metrics.addToCounter(
        Metric.AUTOMATION_RUN_ATTEMPTED,
        1,
        scheduledRunLabels
      );
    };
    const emitFailure = async (
      reason: Exclude<AutomationDispatchFailureReason, 'dispatch_skipped'>,
      errorMessage?: string,
      timeoutLabels?: { method?: string; timeout?: number }
    ): Promise<void> => {
      Metrics.addToCounter(Metric.AUTOMATION_RUN_FAILED, 1, {
        ...scheduledRunLabels,
        reason,
        ...timeoutLabels,
      });
      // Persist the failure as a run record so it stays in the Firestore /
      // BigQuery denominator, forwarding the dispatch error so the owner alert
      // shows what actually failed instead of a generic detail. Best-effort: a
      // metric must never be blocked by a failed/absent persistence path.
      if (this.recordDispatchFailure) {
        try {
          await this.recordDispatchFailure(automationId, reason, errorMessage);
        } catch (recordError) {
          logWarn(
            '[Automation] Poller failed to persist dispatch failure run record',
            {
              automationId,
              reason,
              cause: recordError,
            }
          );
        }
      }
    };

    // A skip is a transient deferral, not an execution failure: the run could
    // not be dispatched yet and is retried on the next poll. Emit a metric only
    // and never persist a RUN record -- persisting to automationRuns would
    // re-fire every poll and flood the success-rate denominator
    // with phantom failures. The skip IS recorded as a non-run automation
    // EVENT (AUT-1537), which lives in a separate collection outside the run
    // denominator, so the failure mode stays queryable without corrupting
    // success rate. Best-effort: the metric is the source of truth.
    const emitSkipped = async (): Promise<void> => {
      Metrics.addToCounter(Metric.AUTOMATION_RUN_SKIPPED, 1, {
        ...scheduledRunLabels,
        reason: 'dispatch_skipped',
      });
      if (this.recordEvent) {
        try {
          await this.recordEvent(automationId, {
            eventType: AutomationEventType.Skipped,
            reason: AutomationSkippedReason.DispatchSkipped,
            executionLocation: 'local',
            triggerSource: 'scheduled',
          });
        } catch (eventError) {
          logWarn('[Automation] Poller failed to persist skip event', {
            automationId,
            cause: eventError,
          });
        }
      }
    };

    const result: PollerDispatchResult = {
      automationId,
      success: false,
      timestamp: now,
    };

    try {
      if (this.dispatchFn) {
        // Use the provided dispatch function (spawns a real droid session)
        const dispatchResult = await this.dispatchFn(automationId);

        if (dispatchResult) {
          // Only track dispatch time on success to allow retry on next poll
          this.lastDispatched.set(automationId, now);
          emitAttempted();
          result.success = true;
          result.runId = dispatchResult.sessionId;
          result.sessionId = dispatchResult.sessionId;
          logInfo('[Automation] Poller dispatched automation via session', {
            automationId,
            sessionId: dispatchResult.sessionId,
          });
        } else {
          result.success = false;
          result.error = 'No authenticated connection available';
          result.failureReason = 'dispatch_skipped';
          await emitSkipped();
          logWarn(
            '[Automation] Poller skipped automation dispatch - no connection',
            {
              automationId,
            }
          );
          // Don't record as failed run or track dispatch time --
          // let the next poll cycle retry when a connection is available.
        }
      } else {
        // Fallback: use control-plane (skeleton/test mode)
        const runResponse = await runAutomationForScheduler(
          { id: automationId },
          this.basePath
        );

        this.lastDispatched.set(automationId, now);
        emitAttempted();

        if (runResponse.success && runResponse.run) {
          result.success = true;
          result.runId = runResponse.run.runId;

          logInfo('[Automation] Poller dispatched automation successfully', {
            automationId,
            runId: result.runId,
          });
        } else {
          result.success = false;
          result.error = runResponse.error?.message ?? 'Unknown error';
          result.failureReason = 'dispatch_failed';
          await emitFailure('dispatch_failed', result.error);

          if (runResponse.retryScheduled) {
            logInfo(
              '[Automation] Poller scheduled a retry after automation failure',
              {
                automationId,
                timestamp: runResponse.retryAt,
              }
            );
          } else if (runResponse.markedDegraded) {
            logWarn(
              '[Automation] Poller marked automation degraded after retry failure',
              {
                automationId,
              }
            );
            await this.emitDegradedEvent(automationId);
          } else {
            logWarn('[Automation] Poller automation dispatch failed', {
              automationId,
              errorMessage: result.error,
            });
          }
        }
      }

      // Invoke callback
      this.onDispatch?.(result);
    } catch (err) {
      // The run start found that another machine owns the automation, which
      // a sync learned after this cycle's check: no run started, so nothing
      // failed, and the next check skips it.
      if (
        err instanceof MetaError &&
        err.message === AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE
      ) {
        logInfo(
          '[Automation] Poller dropped a dispatch of an automation another machine owns',
          { automationId }
        );
        return {
          ...result,
          error: err.message,
          failureReason: 'dispatch_skipped',
        };
      }
      // Treat a thrown dispatch as a terminal failure for this due window
      // (mirroring the control-plane dispatch_failed path): record it so a
      // sub-60s poll interval can't re-fire and persist duplicate
      // dispatch_exception records within the same cron minute, and so the
      // slot stays covered until the next cron occurrence even when the
      // caller's lastRunAt write fails (AUT-2752). The next scheduled
      // occurrence still retries. (Skips deliberately do NOT set this, since
      // they are transient deferrals that should retry immediately.)
      this.lastDispatched.set(automationId, now);
      result.success = false;
      result.error = getAutomationRunFailureDetail(err) ?? 'Unknown error';
      const failureReason = classifyDispatchExceptionReason(err);
      result.failureReason = failureReason;
      emitAttempted();
      // A dispatch that failed after the run session was registered is a
      // session-backed failure: the dispatcher stamped the error on the run
      // and the session close reports it, so writing the session-less
      // dispatch-failure record too would count the run twice.
      const ownedBySessionId =
        err instanceof MetaError && typeof err.metadata?.sessionId === 'string'
          ? err.metadata.sessionId
          : undefined;
      if (ownedBySessionId) {
        result.sessionId = ownedBySessionId;
      } else {
        await emitFailure(
          failureReason,
          result.error,
          err instanceof TimeoutError
            ? {
                ...(typeof err.metadata?.method === 'string'
                  ? { method: err.metadata.method }
                  : {}),
                ...(typeof err.metadata?.timeout === 'number'
                  ? { timeout: err.metadata.timeout }
                  : {}),
              }
            : undefined
        );
      }

      logException(err, '[Automation] Poller exception during dispatch', {
        automationId,
      });

      // Invoke error callback
      if (err instanceof Error) {
        this.onError?.(automationId, err);
      }
    }

    return result;
  }
}
