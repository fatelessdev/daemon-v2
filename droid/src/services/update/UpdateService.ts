/**
 * UpdateService wrapper for factory-cli
 *
 * This is a thin wrapper around @factory/updater that wires up
 * the terminal spinner UI for the CLI user experience.
 */

import { monitorEventLoopDelay } from 'perf_hooks';

import {
  DAEMON_FAILED_START_UPDATE_WAIT_MS,
  DAEMON_UPDATE_INSTALL_DRAIN_MS,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logException, logInfo, logWarn } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  SpanAttribute,
  StartupOperationJoin,
  StartupOperationOutcome,
  StartupPhase,
} from '@factory/logging/tracing/startup';
import { SettingsManager } from '@factory/runtime/settings';
import { writeSettingsFile } from '@factory/runtime/settings/user-settings-files';
import {
  ReleaseUnavailableError,
  Updater,
  UpdaterState,
  UpdaterStateType,
  UpdateOutcome,
  UpdateSkipReason,
  classifyUpdateError,
  releaseIdentifier,
} from '@factory/updater';
import {
  isTimeoutError,
  raceWithAbort,
  withTimeout,
} from '@factory/utils/function';

import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { UpdateDecisionKind, UpdateDrainKind } from '@/services/update/enums';
import {
  getUpdateService,
  getCliRemoteConfig,
  relaunchAsChild,
  setUpdaterStateForwarder,
} from '@/services/update/getUpdateService';
import {
  getAutoUpdateStatus,
  getUpdatePolicySnapshotPath,
} from '@/services/update/status';
import type {
  AutoUpdateStatus,
  UpdateDrainOutcome,
  UpdateReport,
  UpdateRunSnapshot,
} from '@/services/update/types';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  SHUTDOWN_HOOK_PRIORITY,
  UPDATE_ABORT_DRAIN_TIMEOUT_MS,
} from '@/utils/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  beginStartupMetricPhase,
  runBlockingStartupPhase,
  startBackgroundStartupOperation,
  withStartupLatency,
} from '@/utils/startupLatency';
import { getLaunchArgv } from '@/utils/startupProcess';
import type { StartupMetricPhase } from '@/utils/types';

// Latest updater state from any mode: the non-blocking installer emits here
// directly and getUpdateService forwards the blocking updater's states. The
// footer renders it and the exit drain reads the install phase from it.
let nonBlockingUpdateState: UpdaterState | null = null;
const stateListeners = new Set<(state: UpdaterState | null) => void>();

// Recorder-backed phases for the non-blocking flow, ended from the async
// completion callbacks so the metric duration comes from the same record
// that opened when the update began.
let nonBlockingUpdatePhase: StartupMetricPhase | null = null;
let nonBlockingUpdateInstallPhase: StartupMetricPhase | null = null;

/**
 * A drainable update operation: the retained outcome promise plus the abort
 * owner the exit drain uses to cancel it.
 */
interface UpdateOperationRecord {
  promise: Promise<UpdateOutcome>;
  controller: AbortController;
}

/**
 * Operation records retained for the shutdown drain hook. `pendingOperation`
 * is the current runConditionalUpdate run, from its first synchronous line;
 * a decision held until it can execute (deferUpdateDecision) replaces it
 * with the continuation under the same controller. `pendingInstall` is a
 * running non-blocking install. Keeping them at module scope lets the drain
 * wait for the update to reach a terminal state before the process exits.
 * Without this, a fire-and-forget upgrade that was still downloading when
 * the CLI crashed would be killed mid-flight and the next restart would hit
 * the same bug -- defeating the point of auto-update.
 */
let pendingOperation: UpdateOperationRecord | null = null;
let pendingInstall: UpdateOperationRecord | null = null;
let drainHookRegistered = false;
let tuiUpdateDecisionPromise: Promise<UpdateOutcome> | null = null;

const PRE_RESTART_FLUSH_TIMEOUT_MS = 2_000;
const UPDATE_CHECK_TIMEOUT_MS = 10_000;

/** How often `update_install` samples RSS for its peak. */
const UPDATE_INSTALL_RSS_SAMPLE_MS = 50;

type UpdateDecision =
  | {
      kind: UpdateDecisionKind.Allowed;
      environment: ReturnType<typeof getEnv>;
    }
  | { kind: UpdateDecisionKind.Denied }
  | { kind: UpdateDecisionKind.Deferred };

type AllowedUpdateDecision = Extract<
  UpdateDecision,
  { kind: UpdateDecisionKind.Allowed }
>;

/**
 * Persist the org's last authoritative `disableAutoUpdate` decision so the
 * policy survives auth-state changes: logging out must not re-enable
 * auto-update on a machine whose organization disabled it. The snapshot sits
 * on the sandbox deny-write floor with the other trusted user files, so it
 * commits through the settings seam: locally when unsealed, through the
 * supervisor from inside a whole-process seal.
 */
async function writeLastKnownUpdatePolicy(
  disableAutoUpdate: boolean
): Promise<void> {
  try {
    await writeSettingsFile(
      getUpdatePolicySnapshotPath(),
      `${JSON.stringify({ disableAutoUpdate })}\n`
    );
  } catch (error) {
    logWarn('Failed to persist last-known update policy', { cause: error });
  }
}

/** Rewrites until the newest pre-exit authoritative value is on disk. */
async function persistLastKnownUpdatePolicy(
  settingsManager: SettingsManager
): Promise<void> {
  let desired: boolean | undefined;
  const observe = (): void => {
    if (!settingsManager.isOrgPolicyAuthoritative()) return;
    const { orgSettings } = settingsManager.getOrgAuthoritySnapshot();
    desired = orgSettings?.general?.disableAutoUpdate === true;
  };
  const observeUntilExit = (): void => {
    if (!getShutdownCoordinator().exitSignal.aborted) observe();
  };
  settingsManager.on('org-authority-changed', observeUntilExit);
  observe();
  let written: boolean | undefined;
  try {
    while (desired !== undefined && desired !== written) {
      written = desired;
      await writeLastKnownUpdatePolicy(written);
    }
  } finally {
    settingsManager.off('org-authority-changed', observeUntilExit);
  }
}

interface RunConditionalUpdateOptions {
  /**
   * Whether blocking update paths should restart the current process after a
   * successful install.
   */
  restartBlockingUpdate: boolean;
  /**
   * Whether a no-restart blocking install should warm the new binary before
   * returning. Disable when the caller will relaunch it immediately.
   */
  warmAfterInstall?: boolean;
  /** Startup-root classification for update check and blocking install work. */
  join?: StartupOperationJoin;
  /**
   * Recovery after startup failed before the ordinary update pass. Unknown
   * policy may not block recovery, but an explicit disable in the best-known
   * identity-scoped snapshot remains binding.
   */
  breakGlass?: boolean;
  /** Resolve after policy classification and continue retained and detached. */
  detachCheckAfterDecision?: boolean;
  /** Window a retained continuation waits out before it decides and checks. */
  executionReady?: Promise<void>;
  /** Filled for a caller that says what became of the run; see UpdateReport. */
  report?: UpdateReport;
}

/** A started run: the caller's options plus the abort owner every leg shares. */
type UpdateRun = RunConditionalUpdateOptions & {
  operationAbortController: AbortController;
};

interface RunDaemonStartupConditionalUpdateOptions extends Pick<
  RunConditionalUpdateOptions,
  'restartBlockingUpdate' | 'report'
> {
  runWithTimeout: <T>(fn: () => Promise<T>, fallback: T) => Promise<T>;
}

const NOT_STARTED_UPDATE_STATE = 'not-started';
type ExitDrainUpdateState = UpdaterStateType | typeof NOT_STARTED_UPDATE_STATE;

const ABORTABLE_UPDATE_STATES = new Set<ExitDrainUpdateState>([
  NOT_STARTED_UPDATE_STATE,
  UpdaterStateType.Checking,
  UpdaterStateType.UpdateAvailable,
  UpdaterStateType.Downloading,
  UpdaterStateType.Verifying,
]);

function getCurrentUpdateStateType(): ExitDrainUpdateState | null {
  return (
    nonBlockingUpdateState?.type ??
    (pendingInstall ? NOT_STARTED_UPDATE_STATE : null)
  );
}

/**
 * Wait for any in-flight non-blocking update to reach a terminal state,
 * bounded by `timeoutMs`. Safe to call when nothing is in flight.
 */
export async function awaitInFlightUpdate(
  timeoutMs: number,
  pending = pendingInstall?.promise
): Promise<UpdateDrainOutcome> {
  if (!pending) return { kind: UpdateDrainKind.None };

  try {
    // `pending` never rejects: the chain in executeAuthorizedUpdate converts
    // rejections into a resolved Error outcome.
    const outcome = await withTimeout(pending, timeoutMs);
    return { kind: UpdateDrainKind.Settled, outcome };
  } catch (error) {
    if (isTimeoutError(error)) {
      return { kind: UpdateDrainKind.Timeout };
    }
    throw error;
  }
}

/**
 * Exit-time drain policy. A single state read decides both whether to abort
 * the in-flight update and which drain budget applies, so a
 * `verifying -> installing` transition cannot pair the short abort budget
 * with an install we did not abort.
 */
export async function drainInFlightUpdateForExit(): Promise<{
  outcome: UpdateDrainOutcome;
  timeoutMs: number;
}> {
  const pendingDecision = pendingOperation;
  if (pendingDecision) {
    pendingDecision.controller.abort();
    // A detached operation can be awaiting a blocking install (rollback or
    // forced) that the abort no longer reaches; the same single state read
    // decides its budget, so a mid-install exit gets the install-safe drain
    // instead of the 2s abort budget.
    const decisionStateType = getCurrentUpdateStateType();
    const installing =
      decisionStateType !== null &&
      !ABORTABLE_UPDATE_STATES.has(decisionStateType);
    const decisionTimeoutMs = installing
      ? DAEMON_UPDATE_INSTALL_DRAIN_MS
      : UPDATE_ABORT_DRAIN_TIMEOUT_MS;
    const decision = withTimeout(pendingDecision.promise, decisionTimeoutMs);
    // An install cut short can leave the binary unusable, so even an exit on
    // schedule waits for it.
    if (installing) getShutdownCoordinator().deferExit(decision);
    try {
      const outcome = await decision;
      if (!pendingInstall) {
        return {
          outcome: { kind: UpdateDrainKind.Settled, outcome },
          timeoutMs: decisionTimeoutMs,
        };
      }
    } catch (error) {
      if (isTimeoutError(error)) {
        return {
          outcome: { kind: UpdateDrainKind.Timeout },
          timeoutMs: decisionTimeoutMs,
        };
      }
      throw error;
    }
  }

  const stateType = getCurrentUpdateStateType();
  const abortForExit =
    stateType !== null && ABORTABLE_UPDATE_STATES.has(stateType);
  const timeoutMs = abortForExit
    ? UPDATE_ABORT_DRAIN_TIMEOUT_MS
    : DAEMON_UPDATE_INSTALL_DRAIN_MS;
  if (abortForExit) {
    pendingInstall?.controller.abort();
  }
  const drained = awaitInFlightUpdate(timeoutMs);
  if (!abortForExit) getShutdownCoordinator().deferExit(drained);
  return { outcome: await drained, timeoutMs };
}

/** The run held for the exit drain: its decision, or the install it handed to. */
function retainedRun(): UpdateOperationRecord | null {
  return pendingOperation ?? pendingInstall;
}

/** The retained run's end, following a decision into the install it hands to. */
function settleRetainedRun(): Promise<UpdateOutcome> | undefined {
  return retainedRun()?.promise.then(
    (outcome) => settleRetainedRun() ?? outcome
  );
}

/**
 * Called by a daemon whose startup failed, before it requests its exit, so
 * the install its startup update handed off to lands and the supervisor's
 * restart runs the new binary instead of failing the same way again. A run
 * still deciding (parked until org policy is authoritative) has no install
 * to protect, so the exit's drain cancels it unless `wholeRun` waits for it.
 * Org policy that refused this process's credential stays refused until the
 * credential changes, which a failed start does not wait for.
 * The exit that follows drains like any other, so a failed start waits, then
 * drains, and `DAEMON_EXIT_BUDGET_MS` counts both.
 */
export async function finishUpdateBeforeFailedStartExit(
  wholeRun = false
): Promise<void> {
  const outcome = await awaitInFlightUpdate(
    DAEMON_FAILED_START_UPDATE_WAIT_MS,
    wholeRun &&
      !SettingsManager.getInstance().getOrgAuthoritySnapshot().authFailed
      ? settleRetainedRun()
      : undefined
  );
  if (outcome.kind === UpdateDrainKind.Settled) {
    logInfo('Finished in-flight update before failed-start exit', {
      outcome: outcome.outcome,
    });
  } else if (outcome.kind === UpdateDrainKind.Timeout) {
    logWarn('In-flight update outlasted the failed-start wait', {
      timeout: DAEMON_FAILED_START_UPDATE_WAIT_MS,
    });
  }
}

function ensureDrainHookRegistered(): void {
  if (drainHookRegistered) return;
  drainHookRegistered = true;
  getShutdownCoordinator().registerHook(
    'update-drain',
    async () => {
      const { outcome, timeoutMs } = await drainInFlightUpdateForExit();
      if (outcome.kind === UpdateDrainKind.Timeout) {
        logWarn('Exiting while non-blocking update still in progress', {
          timeout: timeoutMs,
        });
      } else if (outcome.kind === UpdateDrainKind.Settled) {
        logInfo(
          outcome.outcome === UpdateOutcome.Cancelled
            ? 'Cancelled in-flight update before exit'
            : 'Drained in-flight update before exit',
          {
            timeout: timeoutMs,
            outcome: outcome.outcome,
          }
        );
      } else if (outcome.kind === UpdateDrainKind.None) {
        logInfo('No in-flight update to drain before exit');
      }
    },
    {
      priority: SHUTDOWN_HOOK_PRIORITY.UpdateDrain,
      timeoutMs: DAEMON_UPDATE_INSTALL_DRAIN_MS,
    }
  );
}

function emitNonBlockingState(state: UpdaterState | null) {
  nonBlockingUpdateState = state;
  stateListeners.forEach((listener) => listener(state));
}

let updaterStateForwarderWired = false;

/**
 * Blocking updates report every state through the non-blocking channel, so
 * the footer renders them while Ink owns the terminal and the exit drain
 * reads them in every mode. Wired once at the first update entry point —
 * before any state can be emitted — instead of at import time, so the
 * coupling is explicit and independent of module load order.
 */
function ensureUpdaterStateForwarderWired(): void {
  if (updaterStateForwarderWired) return;
  updaterStateForwarderWired = true;
  setUpdaterStateForwarder(emitNonBlockingState);
}

export function subscribeToNonBlockingUpdates(
  listener: (state: UpdaterState | null) => void
): () => void {
  stateListeners.add(listener);
  listener(nonBlockingUpdateState); // Immediately call with current state
  return () => stateListeners.delete(listener);
}

export function getNonBlockingUpdateState(): UpdaterState | null {
  return nonBlockingUpdateState;
}

/**
 * The process's reported run as it reads now, for its caller to put into
 * words. The updater's state belongs to the process, so this describes a
 * report only while its run is the one run the process started.
 */
export function snapshotUpdateRun({
  finding,
}: UpdateReport): UpdateRunSnapshot {
  const retained = retainedRun() !== null;
  const state = nonBlockingUpdateState;
  if (finding && 'release' in finding && !finding.published) {
    if (state?.type === UpdaterStateType.Complete && state.skipped) {
      return { finding: { nothing: state.reason }, retained };
    }
    if (state?.type === UpdaterStateType.Error) {
      return { finding, retained, failed: classifyUpdateError(state.error) };
    }
  }
  return { finding, retained };
}

/**
 * Helper to report update latency metric.
 * Centralizes all CLI_STARTUP_UPDATE_LATENCY metric reporting. Failure
 * detail stays in the logs; `errorMessage` is unbounded and must not be a
 * metric label.
 */
export function reportUpdateLatency(
  phase: StartupMetricPhase,
  outcome: UpdateOutcome,
  source?: string
): void {
  phase.end(
    { outcome, ...(source && { source }) },
    { failed: outcome === UpdateOutcome.Error }
  );
}

/**
 * Open the `update_install` phase. Its span also records the process's RSS
 * when it opens, its peak RSS while it is open, and the longest event-loop
 * stall while installing, which the update perf gate reads to bound the
 * memory the installer adds and how long it blocks the UI.
 */
export function beginUpdateInstallPhase(
  phaseOptions?: Parameters<typeof beginStartupMetricPhase>[1]
): StartupMetricPhase {
  const phase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_INSTALL_LATENCY,
    phaseOptions
  );
  const sampleRss = () => getAgentProcessHost().memoryUsage().rss;
  const startRssBytes = sampleRss();
  // Sampled rather than read from process.resourceUsage().maxRSS, which is
  // the process's lifetime peak: a startup spike before the install sets it.
  let maxRssBytes = startRssBytes;
  const rssSampler = setInterval(() => {
    maxRssBytes = Math.max(maxRssBytes, sampleRss());
  }, UPDATE_INSTALL_RSS_SAMPLE_MS);
  rssSampler.unref();
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  eventLoopDelay.enable();
  const stopSampling = () => {
    clearInterval(rssSampler);
    eventLoopDelay.disable();
  };
  return {
    ...phase,
    end(labels, endOptions) {
      stopSampling();
      return phase.end(labels, {
        ...endOptions,
        attributes: {
          ...endOptions?.attributes,
          [SpanAttribute.FACTORY_UPDATE_START_RSS_BYTES]: startRssBytes,
          [SpanAttribute.FACTORY_UPDATE_MAX_RSS_BYTES]: Math.max(
            maxRssBytes,
            sampleRss()
          ),
          [SpanAttribute.FACTORY_UPDATE_EVENT_LOOP_MAX_STALL_MS]: Math.round(
            eventLoopDelay.max / 1e6
          ),
        },
      });
    },
    endWithoutMetric() {
      stopSampling();
      phase.endWithoutMetric();
    },
  };
}

export function reportUpdateInstallLatency(
  phase: StartupMetricPhase,
  outcome: UpdateOutcome,
  source: string
): void {
  phase.end({ outcome, source }, { failed: outcome === UpdateOutcome.Error });
}

function reportNonBlockingUpdateInstallLatency(
  outcome: UpdateOutcome,
  source: string
): void {
  if (nonBlockingUpdateInstallPhase === null) return;
  reportUpdateInstallLatency(nonBlockingUpdateInstallPhase, outcome, source);
  nonBlockingUpdateInstallPhase = null;
}

function recordCancelledNonBlockingUpdate(): void {
  if (nonBlockingUpdatePhase !== null) {
    reportUpdateLatency(
      nonBlockingUpdatePhase,
      UpdateOutcome.Cancelled,
      'non-blocking-upgrade'
    );
    nonBlockingUpdatePhase = null;
  }
  reportNonBlockingUpdateInstallLatency(
    UpdateOutcome.Cancelled,
    'non-blocking-upgrade'
  );
  emitNonBlockingState(null);
}

function reportDaemonNoRestartLatency(
  phase: StartupMetricPhase,
  outcome: UpdateOutcome
): void {
  reportUpdateLatency(
    phase,
    outcome === UpdateOutcome.Updated
      ? UpdateOutcome.UpdatedNoRestart
      : outcome,
    'daemon-no-restart'
  );
}

async function flushTelemetryBeforeRestart(): Promise<void> {
  const timeoutSentinel = Symbol('pre-restart-flush-timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const flushPromise = CliTelemetryClient.getInstance().forceFlush();
    const result = await Promise.race([
      flushPromise.then(() => undefined),
      new Promise<typeof timeoutSentinel>((resolve) => {
        timer = setTimeout(
          () => resolve(timeoutSentinel),
          PRE_RESTART_FLUSH_TIMEOUT_MS
        );
        timer.unref?.();
      }),
    ]);

    if (result === timeoutSentinel) {
      logWarn('Pre-restart telemetry flush timed out', {
        timeout: PRE_RESTART_FLUSH_TIMEOUT_MS,
      });
      void flushPromise.catch((error) => {
        logWarn('Pre-restart telemetry flush failed after timeout', {
          cause: error,
        });
      });
    }
  } catch (error) {
    logWarn('Pre-restart telemetry flush failed', { cause: error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function logUnpublishedPremReleaseSkip(): void {
  logInfo(
    'Auto-update skipped: the customer Prem publishes no approved Droid release'
  );
}

/** A customer Prem's answer to an update check while it has no release. */
export const UNPUBLISHED_PREM_RELEASE = Symbol('unpublished-prem-release');

/**
 * Runs an update check, answering {@link UNPUBLISHED_PREM_RELEASE} when a
 * customer Prem says it has no published Droid release. Its computers keep
 * their installed Droid until the operator publishes one, so that check is
 * skipped rather than failed.
 */
export async function classifyUnpublishedPremRelease<T>(
  check: () => Promise<T>
): Promise<T | typeof UNPUBLISHED_PREM_RELEASE> {
  try {
    return await check();
  } catch (error) {
    if (
      error instanceof ReleaseUnavailableError &&
      getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
    ) {
      return UNPUBLISHED_PREM_RELEASE;
    }
    throw error;
  }
}

/** The startup outcome of a check run through {@link classifyUnpublishedPremRelease}. */
export function premReleaseCheckOutcome(
  result: unknown
): StartupOperationOutcome {
  return result === UNPUBLISHED_PREM_RELEASE
    ? StartupOperationOutcome.Skipped
    : StartupOperationOutcome.Success;
}

/** The execution leg's view of a status: off denies, unknown defers. */
function toUpdateDecision(
  status: AutoUpdateStatus,
  signal?: AbortSignal
): UpdateDecision {
  if (status.state === 'on') {
    signal?.throwIfAborted();

    return { kind: UpdateDecisionKind.Allowed, environment: getEnv() };
  }

  if (status.state === 'off') return { kind: UpdateDecisionKind.Denied };

  if (status.state === 'unknown') return { kind: UpdateDecisionKind.Deferred };

  return status satisfies never;
}

/** Relaunch the installed binary as this process's child. */
async function relaunchUpdatedBinary(): Promise<void> {
  await flushTelemetryBeforeRestart();
  // A headless daemon has no renderer to tear down, but still releases any
  // stdin resumed during startup before the child inherits the terminal.
  await relaunchAsChild('update', getLaunchArgv().slice(2));
}

/**
 * Decide whether this run may update at all, from getAutoUpdateStatus. A
 * decision that read authoritative org policy is persisted for later
 * logged-out or break-glass runs before it is acted on. Returns the decision
 * the execution leg consumes: denied when this run must not update, or
 * deferred when the ordinary configured-principal path cannot know org
 * policy yet. `signal` ends this consumer's joins and is checked around the
 * policy write, so an aborted caller never acts on the decision; a write
 * already started still completes. `report` keeps a status that turns the
 * update off, or that it could not decide.
 */
async function authorizeUpdate(
  breakGlass: boolean,
  signal?: AbortSignal,
  report?: UpdateReport
): Promise<UpdateDecision> {
  const status = await getAutoUpdateStatus({ breakGlass, signal }).catch(
    (error: unknown) => {
      // A failed decision is this run's finding; an abort is not a failure.
      if (report && !signal?.aborted) {
        report.finding = { nothing: 'decisionFailed' };
      }
      throw error;
    }
  );

  if (status.orgAuthority) {
    // Refresh the persisted last-known org decision so logging out later
    // cannot re-enable auto-update on a machine whose org disabled it.
    // Persist the manager's org-authority snapshot, not the service copy:
    // the service applies snapshots on an async settings-changed handler,
    // so a cold start can reach this line before the org value propagated
    // — and the persisted decision must be the org layer's, not the merged
    // hierarchy's, so a user-level disable never binds future logged-out
    // runs as if it were org policy.
    signal?.throwIfAborted();
    const settingsManager = SettingsManager.getInstance();
    const persisted = persistLastKnownUpdatePolicy(settingsManager);
    getShutdownCoordinator().deferExit(persisted);
    await persisted;
    signal?.throwIfAborted();

    // A moved authority version means the decision read a superseded
    // snapshot; decide again from the live one.
    if (
      settingsManager.getOrgAuthoritySnapshot().version !==
      status.orgAuthority.version
    ) {
      if (breakGlass) return authorizeUpdate(breakGlass, signal, report);

      return { kind: UpdateDecisionKind.Deferred };
    }
  }

  if (report && status.state === 'off') report.finding = { status };
  return toUpdateDecision(status, signal);
}

function runUpdateDecision(options: UpdateRun): Promise<UpdateDecision> {
  const { signal } = options.operationAbortController;
  const operation = () =>
    authorizeUpdate(options.breakGlass ?? false, signal, options.report);
  return options.join === StartupOperationJoin.Detached
    ? startBackgroundStartupOperation(StartupPhase.UpdateDecision, operation, {
        signal,
      })
    : runBlockingStartupPhase(StartupPhase.UpdateDecision, operation, {
        signal,
      });
}

/**
 * Run the bounded update check and any install it finds for an already
 * authorized run. Owns the recorder-backed total-latency phase; every exit
 * path projects the metric from it. Upgrades hand off to a non-blocking
 * install retained in `pendingInstall` for the exit drain.
 */
async function executeAuthorizedUpdate(
  decision: AllowedUpdateDecision,
  {
    restartBlockingUpdate,
    warmAfterInstall,
    join,
    operationAbortController,
    report,
  }: Pick<
    UpdateRun,
    | 'restartBlockingUpdate'
    | 'warmAfterInstall'
    | 'join'
    | 'operationAbortController'
    | 'report'
  >
): Promise<UpdateOutcome> {
  const { environment } = decision;

  // One recorder-backed operation spans the whole conditional update; every
  // exit path projects the total metric from it.
  const totalPhase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_LATENCY,
    { join }
  );

  const updater = getUpdateService();
  const { signal } = operationAbortController;
  const rawRollbackEnv = process.env.ROLLBACK_ENABLED;
  const rollbackEnabled =
    rawRollbackEnv === undefined ? true : String(rawRollbackEnv) === 'true';
  const forceBlockingUpdate =
    process.env.DROID_FORCE_BLOCKING_UPDATE === 'true';

  let updateInfo;
  try {
    // Classified inside the measured operation so the check records a skip
    // rather than an error.
    updateInfo = await withStartupLatency(
      Metric.CLI_STARTUP_UPDATE_CHECK_LATENCY,
      () =>
        classifyUnpublishedPremRelease(() =>
          withTimeout(
            updater.checkForUpdates({ signal }),
            UPDATE_CHECK_TIMEOUT_MS
          )
        ),
      {},
      { join, signal, outcome: premReleaseCheckOutcome }
    );
  } catch (error) {
    if (signal.aborted) {
      reportUpdateLatency(totalPhase, UpdateOutcome.Cancelled);
      return UpdateOutcome.Cancelled;
    }
    if (isTimeoutError(error)) {
      operationAbortController.abort();
      logWarn(
        'Auto-update skipped: update check did not complete within its cap'
      );
      if (report) report.finding = { nothing: 'checkTimedOut' };
      reportUpdateLatency(totalPhase, UpdateOutcome.Skipped);
      return UpdateOutcome.Skipped;
    }
    if (report) report.finding = { nothing: 'checkFailed' };
    reportUpdateLatency(totalPhase, UpdateOutcome.Error);
    throw error;
  }

  if (updateInfo === UNPUBLISHED_PREM_RELEASE) {
    logUnpublishedPremReleaseSkip();
    if (report) report.finding = { nothing: 'unpublished' };
    reportUpdateLatency(totalPhase, UpdateOutcome.Skipped);
    return UpdateOutcome.Skipped;
  }
  if (!updateInfo) {
    if (report) report.finding = { nothing: 'noRelease' };
    reportUpdateLatency(totalPhase, UpdateOutcome.NoUpdate);
    return UpdateOutcome.NoUpdate;
  }
  const release = releaseIdentifier(updateInfo.version);
  const rollbackRefused = updateInfo.isRollback && !rollbackEnabled;
  // What the check found is recorded before the exit guard, so a start that
  // exits during the check still says what it was offered.
  if (report) {
    report.finding = rollbackRefused
      ? { nothing: UpdateSkipReason.Rollback }
      : { release, published: false };
  }
  // A shutdown that began during the check may already have run the exit
  // drain, which would then not wait for an install's swap.
  if (getShutdownCoordinator().exitSignal.aborted) {
    reportUpdateLatency(totalPhase, UpdateOutcome.Cancelled);
    return UpdateOutcome.Cancelled;
  }
  if (rollbackRefused) {
    logInfo(
      'Rollback detected but rollbacks are disabled (CLI update service)',
      {
        version: updateInfo.version.version,
      }
    );
    reportUpdateLatency(totalPhase, UpdateOutcome.Skipped);
    return UpdateOutcome.Skipped;
  }
  const onPublished =
    report &&
    (() => {
      report.finding = { release, published: true };
    });

  const runBlockingInstall = async (
    source: 'rollback' | 'forced'
  ): Promise<UpdateOutcome> => {
    const installPhase = beginUpdateInstallPhase({ join });
    // The relaunch runs the installed binary at once, warming it as well.
    const warm = restartBlockingUpdate ? false : warmAfterInstall;
    // The operation's signal travels into the install so the exit drain's
    // abort is honored in every pre-install state; the installer ignores it
    // once the actual install starts.
    const install = installPhase.runInContext(() =>
      updater.performUpdate(updateInfo, {
        signal,
        onPublished,
        ...(warm === undefined ? {} : { warmAfterInstall: warm }),
      })
    );
    let outcome: UpdateOutcome;
    try {
      outcome = await install;
    } catch (error) {
      // A throwing installer must still end both phases: a dangling phase is
      // silently dropped at drain and invisible even in uncovered_ms.
      reportUpdateInstallLatency(installPhase, UpdateOutcome.Error, source);
      reportUpdateLatency(totalPhase, UpdateOutcome.Error);
      throw error;
    }
    reportUpdateInstallLatency(installPhase, outcome, source);
    reportUpdateLatency(totalPhase, outcome);
    // The relaunch parks this process as the child's TTY shim until the child
    // exits, so the install phase and its samplers must end before it.
    if (restartBlockingUpdate && outcome === UpdateOutcome.Updated) {
      await relaunchUpdatedBinary();
    }
    return outcome;
  };

  if (updateInfo.isRollback) {
    logInfo('Using blocking update for rollback', {
      version: updateInfo.version.version,
    });
    return runBlockingInstall('rollback');
  }

  // Force blocking update if environment variable is set
  if (forceBlockingUpdate) {
    logInfo('Using blocking update (forced by DROID_FORCE_BLOCKING_UPDATE)', {
      version: updateInfo.version.version,
    });
    return runBlockingInstall('forced');
  }

  // Handle upgrades - ALWAYS non-blocking for better UX
  logInfo('Using non-blocking update for upgrade', {
    version: updateInfo.version.version,
  });

  // Hand the open phases to the async completion callbacks. From here the
  // installer no longer blocks startup, so re-label both spans detached.
  nonBlockingUpdatePhase = totalPhase;
  totalPhase.detach();
  const installPhase = beginUpdateInstallPhase();
  installPhase.detach();
  nonBlockingUpdateInstallPhase = installPhase;

  const admitted = report && Promise.withResolvers<void>();
  const nonBlockingUpdater = new Updater({
    currentVersion: process.env.CLI_VERSION || '',
    remoteConfig: getCliRemoteConfig(),
    deploymentEnv: environment.deploymentEnv,
    onStateChange: (state) => {
      emitNonBlockingState(state); // Track for UI
      if (state.type !== UpdaterStateType.UpdateAvailable) admitted?.resolve();

      // Report latency metric when non-blocking update completes
      if (nonBlockingUpdatePhase !== null) {
        if (state.type === UpdaterStateType.Complete) {
          reportUpdateLatency(
            nonBlockingUpdatePhase,
            state.skipped ? UpdateOutcome.Skipped : UpdateOutcome.Updated
          );
          reportNonBlockingUpdateInstallLatency(
            state.skipped ? UpdateOutcome.Skipped : UpdateOutcome.Updated,
            'non-blocking-upgrade'
          );
          nonBlockingUpdatePhase = null;
        } else if (state.type === UpdaterStateType.Error) {
          reportUpdateLatency(nonBlockingUpdatePhase, UpdateOutcome.Error);
          reportNonBlockingUpdateInstallLatency(
            UpdateOutcome.Error,
            'non-blocking-upgrade'
          );
          nonBlockingUpdatePhase = null;
        }
      }
    },
  });

  // Retain the record so the shutdown drain can wait for it. The .catch
  // converts rejections into a resolved Error outcome so the drain never
  // sees an unhandled rejection; .finally clears the record so a subsequent
  // exitWithCode with no in-flight update returns immediately.
  const installRecord: UpdateOperationRecord = {
    controller: operationAbortController,
    promise: installPhase
      .runInContext(() =>
        nonBlockingUpdater.performUpdate(updateInfo, { signal, onPublished })
      )
      .then((outcome) => {
        if (outcome === UpdateOutcome.Cancelled) {
          recordCancelledNonBlockingUpdate();
        } else {
          reportNonBlockingUpdateInstallLatency(
            outcome,
            'non-blocking-upgrade'
          );
        }
        return outcome;
      })
      .catch((error) => {
        reportNonBlockingUpdateInstallLatency(
          UpdateOutcome.Error,
          'non-blocking-upgrade'
        );
        logException(error, 'Non-blocking update failed');
        return UpdateOutcome.Error;
      })
      .finally(() => {
        if (pendingInstall === installRecord) {
          pendingInstall = null;
        }
      }),
  };
  pendingInstall = installRecord;

  // Report immediate metric for the non-blocking handoff; the operation
  // stays open until the completion callback reports the final outcome.
  totalPhase.emitInterim({ outcome: UpdateOutcome.BackgroundInProgress });
  if (admitted) await Promise.race([admitted.promise, installRecord.promise]);
  return UpdateOutcome.BackgroundInProgress;
}

/**
 * Retain an operation for the exit drain until `promise` settles. The record
 * clears in the first reaction to that settlement, before any caller awaiting
 * the same promise resumes, and resolves to an outcome even when `promise`
 * rejects: the caller owns the failure, the drain only needs the run's end.
 */
function retainPendingOperation(
  operation: Omit<UpdateOperationRecord, 'promise'>,
  promise: Promise<UpdateOutcome>
): void {
  const record: UpdateOperationRecord = {
    ...operation,
    promise: promise.then(
      (outcome) => {
        if (pendingOperation === record) pendingOperation = null;
        return outcome;
      },
      () => {
        if (pendingOperation === record) pendingOperation = null;
        return UpdateOutcome.Error;
      }
    ),
  };
  ensureDrainHookRegistered();
  pendingOperation = record;
}

/**
 * Hold the executing decision in one retained record: past the post-input
 * window when the caller supplies one, then until org policy is
 * authoritative, then decide and run the check with nothing left to wait on
 * between the two. Any earlier classification only answered the caller; a
 * policy commit during a wait is seen by the decision that executes. The
 * exit drain can abort the record in any state between the first wait and
 * the install handoff. A decision reached this late never restarts the
 * process: a blocking install applies on the next start.
 */
function deferUpdateDecision(options: UpdateRun): void {
  const controller = options.operationAbortController;
  const { signal } = controller;
  const run = async (): Promise<UpdateOutcome> => {
    if (options.executionReady) {
      await raceWithAbort(options.executionReady, signal);
    }
    // A logged-out decision never waits: org policy cannot become
    // authoritative for it. Authority can drop again between a wake and the
    // re-decision.
    let decision = await authorizeUpdate(false, signal, options.report);
    while (decision.kind === UpdateDecisionKind.Deferred) {
      await SettingsManager.getInstance().waitForAuthoritativeOrgPolicy(signal);
      decision = await authorizeUpdate(false, signal, options.report);
    }
    signal.throwIfAborted();
    if (decision.kind === UpdateDecisionKind.Denied) {
      return UpdateOutcome.Skipped;
    }
    return executeAuthorizedUpdate(decision, {
      restartBlockingUpdate: false,
      join: StartupOperationJoin.Detached,
      operationAbortController: controller,
      report: options.report,
    });
  };
  retainPendingOperation(
    { controller },
    run()
      .then((outcome) => {
        logInfo('Deferred auto-update completed', { outcome });
        return outcome;
      })
      .catch((error) => {
        if (signal.aborted) return UpdateOutcome.Cancelled;
        logException(error, 'Failed to run deferred auto-update');
        return UpdateOutcome.Error;
      })
  );
}

/**
 * Run conditional update based on update type and ROLLBACK_ENABLED flag:
 * - Upgrades: Always non-blocking (better UX, user restarts when ready)
 * - Rollbacks: Blocking when ROLLBACK_ENABLED=true (safety-critical), skipped when false (production)
 * - Override: DROID_FORCE_BLOCKING_UPDATE=true forces blocking updates for all types
 *
 * Thin composition over the legs: authorizeUpdate classifies whether this
 * run may update, executeAuthorizedUpdate runs the bounded check and install,
 * and deferUpdateDecision holds a decision that cannot execute yet (policy
 * not authoritative, or a detached caller's execution window still open).
 * The run owns one abort controller shared by every leg and is retained for
 * the exit drain before its first await, so an exit during authorization
 * can abort it; a run started after exit began never starts at all. Runs
 * are single-flight: a call while a run or its install is still retained
 * returns Skipped, since two runs would share the updater's staging
 * directory and the one record the exit drain reads.
 */
export function runConditionalUpdate(
  options: RunConditionalUpdateOptions = { restartBlockingUpdate: true }
): Promise<UpdateOutcome> {
  ensureUpdaterStateForwarderWired();
  if (getShutdownCoordinator().exitSignal.aborted) {
    return Promise.resolve(UpdateOutcome.Cancelled);
  }
  if (retainedRun() !== null) {
    logInfo('Auto-update skipped: an update run is already in flight');
    return Promise.resolve(UpdateOutcome.Skipped);
  }
  if (options.report) options.report.finding = { checking: true };

  const run: UpdateRun = {
    ...options,
    operationAbortController: new AbortController(),
  };
  const outcome = runUpdateDecision(run)
    .then((decision) => {
      if (decision.kind === UpdateDecisionKind.Denied) {
        return UpdateOutcome.Skipped;
      }
      if (decision.kind === UpdateDecisionKind.Deferred) {
        deferUpdateDecision(run);
        return UpdateOutcome.Deferred;
      }
      if (run.detachCheckAfterDecision) {
        deferUpdateDecision(run);
        return UpdateOutcome.BackgroundInProgress;
      }
      return executeAuthorizedUpdate(decision, run);
    })
    .catch((error) => {
      if (run.operationAbortController.signal.aborted) {
        return UpdateOutcome.Cancelled;
      }
      throw error;
    });
  retainPendingOperation({ controller: run.operationAbortController }, outcome);
  return outcome;
}

/**
 * Starts one ordinary TUI update decision immediately after settings resolve.
 *
 * The shared promise settles once authoritative policy permits the check, or
 * at once with `Deferred` when policy is not yet authoritative. Either way the
 * retained operation waits out the post-input window, decides again from the
 * policy live at that point, and continues detached with restart disabled.
 */
export function scheduleTuiUpdate(
  readinessWindow: Promise<void>
): Promise<UpdateOutcome> {
  if (!tuiUpdateDecisionPromise) {
    tuiUpdateDecisionPromise = runConditionalUpdate({
      restartBlockingUpdate: false,
      join: StartupOperationJoin.Detached,
      detachCheckAfterDecision: true,
      executionReady: readinessWindow,
    }).catch((error) => {
      logException(error, 'Failed to classify post-input-ready auto-update');
      return UpdateOutcome.Error;
    });
  }
  return tuiUpdateDecisionPromise;
}

/**
 * Daemon startup update coordinator.
 *
 * The daemon gives startup updates a short deadline: a blocking install
 * (rollback, or forced for managed workspaces) that finishes in time restarts
 * from here when `restartBlockingUpdate` allows it, while late completions
 * are only logged so the already-starting daemon cannot be restarted out from
 * under itself. Upgrades hand off to a non-blocking install and never restart.
 */
export async function runDaemonConditionalUpdateRestart({
  restartBlockingUpdate,
  report,
  runWithTimeout,
}: RunDaemonStartupConditionalUpdateOptions): Promise<UpdateOutcome> {
  // Metric parity for timely completions is owned by the inner
  // runConditionalUpdate; this phase only reports the late-completion
  // variant, so the other exits end it without a metric.
  const noRestartPhase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_LATENCY
  );
  // runConditionalUpdate retains the run for the exit drain, so past the
  // startup deadline a shutdown still aborts the check or waits out the swap.
  const updatePromise = runConditionalUpdate({
    restartBlockingUpdate: false,
    warmAfterInstall: false,
    report,
  }).catch((error) => {
    logException(error, '[daemon-startup] Failed to run auto-update');
    return UpdateOutcome.Error;
  });
  // A timely upgrade resolves BackgroundInProgress itself, so only the
  // fallback can mark a missed deadline.
  const outcome = await runWithTimeout<UpdateOutcome | undefined>(
    () => updatePromise,
    undefined
  );

  if (outcome === undefined) {
    logWarn(
      '[daemon-startup] Auto-update did not finish before startup deadline; continuing without restart'
    );
    // Past the deadline the update runs in the background of an already-
    // starting daemon; the late-completion span must not read as blocking.
    noRestartPhase.detach();
    void updatePromise
      .then((lateOutcome) => {
        reportDaemonNoRestartLatency(noRestartPhase, lateOutcome);
        logInfo('[daemon-startup] Auto-update finished after deadline', {
          outcome: lateOutcome,
        });
      })
      .catch((error) => {
        logException(
          error,
          '[daemon-startup] Auto-update failed after deadline'
        );
      });
    return UpdateOutcome.BackgroundInProgress;
  }

  noRestartPhase.endWithoutMetric();

  if (outcome === UpdateOutcome.Updated && restartBlockingUpdate) {
    logInfo(
      '[daemon-startup] Auto-update completed before startup deadline; restarting daemon'
    );
    await relaunchUpdatedBinary();
  }

  return outcome;
}

async function installIdleUpdate(
  controller: AbortController
): Promise<UpdateOutcome> {
  const updater = getUpdateService();
  const updateInfo = await classifyUnpublishedPremRelease(() =>
    updater.checkForUpdates({ signal: controller.signal })
  );
  if (updateInfo === UNPUBLISHED_PREM_RELEASE) {
    logUnpublishedPremReleaseSkip();
    return UpdateOutcome.Skipped;
  }
  if (!updateInfo) return UpdateOutcome.NoUpdate;
  return await updater.performUpdate(updateInfo, {
    // The supervisor immediately launches the updated daemon.
    warmAfterInstall: false,
    signal: controller.signal,
  });
}

/**
 * Install any available update for a daemon that exits once it is idle, so
 * its supervisor restarts it on the new binary. The attempt is retained for
 * the exit drain: a shutdown aborts the check, and once the install starts
 * the drain waits for it, since on Windows an exit between moving droid.exe
 * aside and renaming the new one in leaves no executable.
 */
export function runDaemonIdleUpdate(): Promise<UpdateOutcome> {
  ensureUpdaterStateForwarderWired();
  // An update already in flight (a forced startup install outliving its
  // deadline, or the non-blocking install an upgrade handed off to) holds
  // the update lock and keeps its drain record, and its outcome is this
  // attempt's: the heartbeat triggers once per idle stretch, so a skip here
  // would leave an installed update unapplied until the next activity.
  const inFlight = retainedRun();
  if (inFlight) {
    logInfo('Idle update joining the update already in flight');
    return inFlight.promise.then((outcome) =>
      outcome === UpdateOutcome.BackgroundInProgress
        ? runDaemonIdleUpdate()
        : outcome
    );
  }
  const controller = new AbortController();
  const update = installIdleUpdate(controller).catch((error: unknown) => {
    if (controller.signal.aborted) return UpdateOutcome.Cancelled;
    logException(error, 'Idle update check failed');
    return UpdateOutcome.Error;
  });
  retainPendingOperation({ controller }, update);
  return update;
}
