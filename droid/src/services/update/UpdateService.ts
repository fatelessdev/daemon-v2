/**
 * UpdateService wrapper for factory-cli
 *
 * This is a thin wrapper around @factory/updater that wires up
 * the terminal spinner UI for the CLI user experience.
 */

import { logException, logInfo, logWarn } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  StartupOperationJoin,
  StartupPhase,
} from '@factory/logging/tracing/startup';
import { SettingsManager } from '@factory/runtime/settings';
import { writeSettingsFile } from '@factory/runtime/settings/user-settings-files';
import {
  Updater,
  UpdaterState,
  UpdaterStateType,
  UpdateOutcome,
} from '@factory/updater';
import {
  isTimeoutError,
  raceWithAbort,
  withTimeout,
} from '@factory/utils/function';

import { getEnv } from '@/environment';
import { UpdateDecisionKind, UpdateDrainKind } from '@/services/update/enums';
import {
  getUpdateService,
  getCliRemoteConfig,
  setUpdaterStateForwarder,
} from '@/services/update/getUpdateService';
import {
  getAutoUpdateStatus,
  getUpdatePolicySnapshotPath,
} from '@/services/update/status';
import type {
  AutoUpdateStatus,
  UpdateDrainOutcome,
} from '@/services/update/types';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  SHUTDOWN_HOOK_PRIORITY,
  UPDATE_ABORT_DRAIN_TIMEOUT_MS,
  UPDATE_INSTALL_DRAIN_TIMEOUT_MS,
} from '@/utils/constants';
import { prepareTerminalForProcessHandoff } from '@/utils/interactiveTerminalState';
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

const DAEMON_PRE_RESTART_FLUSH_TIMEOUT_MS = 2_000;
const UPDATE_CHECK_TIMEOUT_MS = 10_000;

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
}

/** A started run: the caller's options plus the abort owner every leg shares. */
type UpdateRun = RunConditionalUpdateOptions & {
  operationAbortController: AbortController;
};

interface RunDaemonStartupConditionalUpdateOptions {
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
  timeoutMs: number
): Promise<UpdateDrainOutcome> {
  const pending = pendingInstall?.promise;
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
      ? UPDATE_INSTALL_DRAIN_TIMEOUT_MS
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
    : UPDATE_INSTALL_DRAIN_TIMEOUT_MS;
  if (abortForExit) {
    pendingInstall?.controller.abort();
  }
  const drained = awaitInFlightUpdate(timeoutMs);
  if (!abortForExit) getShutdownCoordinator().deferExit(drained);
  return { outcome: await drained, timeoutMs };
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
      timeoutMs: UPDATE_INSTALL_DRAIN_TIMEOUT_MS,
    }
  );
}

function emitNonBlockingState(state: UpdaterState | null) {
  nonBlockingUpdateState = state;
  stateListeners.forEach((listener) => listener(state));
}

let updaterStateForwarderWired = false;

/**
 * getUpdateService forwards every blocking-updater state into the tracker
 * above (headless and pre-Ink runs included) before its terminal-owner
 * check; that check only decides whether its raw spinner paints. Wired once
 * at the first update entry point — before any state can be emitted —
 * instead of at import time, so the coupling is explicit and independent of
 * module load order.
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

async function flushTelemetryBeforeDaemonRestart(): Promise<void> {
  const timeoutSentinel = Symbol('daemon-pre-restart-flush-timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const flushPromise = CliTelemetryClient.getInstance().forceFlush();
    const result = await Promise.race([
      flushPromise.then(() => undefined),
      new Promise<typeof timeoutSentinel>((resolve) => {
        timer = setTimeout(
          () => resolve(timeoutSentinel),
          DAEMON_PRE_RESTART_FLUSH_TIMEOUT_MS
        );
        timer.unref?.();
      }),
    ]);

    if (result === timeoutSentinel) {
      logWarn('[daemon-startup] Pre-restart flush timed out', {
        timeout: DAEMON_PRE_RESTART_FLUSH_TIMEOUT_MS,
      });
      void flushPromise.catch((error) => {
        logWarn('[daemon-startup] Pre-restart flush failed after timeout', {
          cause: error,
        });
      });
    }
  } catch (error) {
    logWarn('[daemon-startup] Pre-restart flush failed', { cause: error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

/**
 * Decide whether this run may update at all, from getAutoUpdateStatus. A
 * decision that read authoritative org policy is persisted for later
 * logged-out or break-glass runs before it is acted on. Returns the decision
 * the execution leg consumes: denied when this run must not update, or
 * deferred when the ordinary configured-principal path cannot know org
 * policy yet. `signal` ends this consumer's joins and is checked around the
 * policy write, so an aborted caller never acts on the decision; a write
 * already started still completes.
 */
async function authorizeUpdate(
  breakGlass: boolean,
  signal?: AbortSignal
): Promise<UpdateDecision> {
  const status = await getAutoUpdateStatus({ breakGlass, signal });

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
      if (breakGlass) return authorizeUpdate(breakGlass, signal);

      return { kind: UpdateDecisionKind.Deferred };
    }
  }

  return toUpdateDecision(status, signal);
}

function runUpdateDecision(options: UpdateRun): Promise<UpdateDecision> {
  const { signal } = options.operationAbortController;
  const operation = () => authorizeUpdate(options.breakGlass ?? false, signal);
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
  }: Pick<
    UpdateRun,
    | 'restartBlockingUpdate'
    | 'warmAfterInstall'
    | 'join'
    | 'operationAbortController'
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
    updateInfo = await withStartupLatency(
      Metric.CLI_STARTUP_UPDATE_CHECK_LATENCY,
      () =>
        withTimeout(
          updater.checkForUpdates({ signal }),
          UPDATE_CHECK_TIMEOUT_MS
        ),
      {},
      { join, signal }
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
      reportUpdateLatency(totalPhase, UpdateOutcome.Skipped);
      return UpdateOutcome.Skipped;
    }
    reportUpdateLatency(totalPhase, UpdateOutcome.Error);
    throw error;
  }

  if (!updateInfo) {
    reportUpdateLatency(totalPhase, UpdateOutcome.NoUpdate);
    return UpdateOutcome.NoUpdate;
  }

  // Handle rollbacks
  if (updateInfo.isRollback) {
    if (!rollbackEnabled) {
      logInfo(
        'Rollback detected but rollbacks are disabled (CLI update service)',
        {
          version: updateInfo.version.version,
        }
      );
      reportUpdateLatency(totalPhase, UpdateOutcome.Skipped);
      return UpdateOutcome.Skipped;
    }

    logInfo('Using blocking update for rollback', {
      version: updateInfo.version.version,
    });
    const installPhase = beginStartupMetricPhase(
      Metric.CLI_STARTUP_UPDATE_INSTALL_LATENCY,
      { join }
    );
    // The operation's signal travels into the install so the exit drain's
    // abort is honored in every pre-install state; the installer ignores it
    // once the actual install starts.
    try {
      const outcome = await installPhase.runInContext(() =>
        restartBlockingUpdate
          ? updater.runAutoUpdate({ signal })
          : updater.performUpdate(updateInfo, {
              launchUpdatedAsChild: false,
              signal,
              ...(warmAfterInstall === undefined ? {} : { warmAfterInstall }),
            })
      );
      reportUpdateInstallLatency(installPhase, outcome, 'rollback');
      reportUpdateLatency(totalPhase, outcome);
      return outcome;
    } catch (error) {
      // A throwing installer must still end both phases: a dangling phase is
      // silently dropped at drain and invisible even in uncovered_ms.
      reportUpdateInstallLatency(installPhase, UpdateOutcome.Error, 'rollback');
      reportUpdateLatency(totalPhase, UpdateOutcome.Error);
      throw error;
    }
  }

  // Force blocking update if environment variable is set
  if (forceBlockingUpdate) {
    logInfo('Using blocking update (forced by DROID_FORCE_BLOCKING_UPDATE)', {
      version: updateInfo.version.version,
    });
    const installPhase = beginStartupMetricPhase(
      Metric.CLI_STARTUP_UPDATE_INSTALL_LATENCY,
      { join }
    );
    try {
      const outcome = await installPhase.runInContext(() =>
        restartBlockingUpdate
          ? updater.runAutoUpdate({ signal })
          : updater.performUpdate(updateInfo, {
              launchUpdatedAsChild: false,
              signal,
              ...(warmAfterInstall === undefined ? {} : { warmAfterInstall }),
            })
      );
      reportUpdateInstallLatency(installPhase, outcome, 'forced');
      reportUpdateLatency(totalPhase, outcome);
      return outcome;
    } catch (error) {
      // A throwing installer must still end both phases: a dangling phase is
      // silently dropped at drain and invisible even in uncovered_ms.
      reportUpdateInstallLatency(installPhase, UpdateOutcome.Error, 'forced');
      reportUpdateLatency(totalPhase, UpdateOutcome.Error);
      throw error;
    }
  }

  // Handle upgrades - ALWAYS non-blocking for better UX
  logInfo('Using non-blocking update for upgrade', {
    version: updateInfo.version.version,
  });

  // Hand the open phases to the async completion callbacks. From here the
  // installer no longer blocks startup, so re-label both spans detached.
  nonBlockingUpdatePhase = totalPhase;
  totalPhase.detach();
  const installPhase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_INSTALL_LATENCY
  );
  installPhase.detach();
  nonBlockingUpdateInstallPhase = installPhase;

  const nonBlockingUpdater = new Updater({
    currentVersion: process.env.CLI_VERSION || '',
    binaryName: process.platform === 'win32' ? 'droid.exe' : 'droid',
    remoteConfig: getCliRemoteConfig(),
    deploymentEnv: environment.deploymentEnv,
    onStateChange: (state) => {
      emitNonBlockingState(state); // Track for UI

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
        } else if (state.type === UpdaterStateType.PendingInstall) {
          // Windows: update staged, will apply on next restart
          reportUpdateLatency(
            nonBlockingUpdatePhase,
            UpdateOutcome.PendingRestart
          );
          reportNonBlockingUpdateInstallLatency(
            UpdateOutcome.PendingRestart,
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
        nonBlockingUpdater.performUpdate(updateInfo, {
          launchUpdatedAsChild: false,
          signal,
        })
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
    let decision = await authorizeUpdate(false, signal);
    while (decision.kind === UpdateDecisionKind.Deferred) {
      await SettingsManager.getInstance().waitForAuthoritativeOrgPolicy(signal);
      decision = await authorizeUpdate(false, signal);
    }
    signal.throwIfAborted();
    if (decision.kind === UpdateDecisionKind.Denied) {
      return UpdateOutcome.Skipped;
    }
    return executeAuthorizedUpdate(decision, {
      restartBlockingUpdate: false,
      join: StartupOperationJoin.Detached,
      operationAbortController: controller,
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
  if (pendingOperation !== null || pendingInstall !== null) {
    logInfo('Auto-update skipped: an update run is already in flight');
    return Promise.resolve(UpdateOutcome.Skipped);
  }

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
 * from here, while late completions are only logged so the already-starting
 * daemon cannot be restarted out from under itself. Upgrades hand off to a
 * non-blocking install and never restart.
 */
export async function runDaemonConditionalUpdateRestart({
  runWithTimeout,
}: RunDaemonStartupConditionalUpdateOptions): Promise<UpdateOutcome> {
  // Metric parity for timely completions is owned by the inner
  // runConditionalUpdate; this phase only reports the late-completion
  // variant, so the other exits end it without a metric.
  const noRestartPhase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_LATENCY
  );
  const updatePromise = runConditionalUpdate({
    restartBlockingUpdate: false,
    warmAfterInstall: false,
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

  if (outcome === UpdateOutcome.Updated) {
    logInfo(
      '[daemon-startup] Auto-update completed before startup deadline; restarting daemon'
    );
    await flushTelemetryBeforeDaemonRestart();
    // Headless daemons have no renderer teardown, but still release any stdin
    // resumed during startup before the child inherits the terminal.
    await prepareTerminalForProcessHandoff();
    // The exit drain lets an install finish but never grants the restart: a
    // daemon told to stop must not start its replacement.
    if (getShutdownCoordinator().exitSignal.aborted) {
      logInfo(
        '[daemon-startup] Auto-update completed during shutdown; not restarting daemon'
      );
      return outcome;
    }
    await Updater.launchUpdatedAsChild(getLaunchArgv().slice(2));
  }

  return outcome;
}
