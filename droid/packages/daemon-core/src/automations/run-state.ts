/**
 * Run state management for restart-safe recovery.
 *
 * This module provides persistent tracking of in-flight automation runs
 * so that desktop restarts during execution can:
 * 1. Identify interrupted runs
 * 2. Mark them as failed with appropriate diagnostic context
 * 3. Avoid creating duplicate completion records
 *
 * State files are stored in .factory/run-state/<automationId>.json
 *
 * The run session markers at the end of this module are the same idea for
 * the runs the daemon executes as droid sessions (AutomationSyncService):
 * written at registration, removed at the terminal outcome, and reported as
 * `daemon_restarted` by the next daemon start when they survive one.
 */

import * as fs from 'fs';

import { AutomationRunStatus } from '@factory/common/api/v0/automations';
import { AUTOMATION_RUN_EXECUTION_LOCATIONS } from '@factory/common/automations';
import { logException, logInfo, logWarn } from '@factory/logging';
import { isAutomationRunTriggerSource } from '@factory/utils/automations';

import { createMarkerStore, isProcessWriterAlive } from './marker-store';
import {
  InFlightRunStateSchema,
  clearInFlightRun,
  getInFlightRuns,
  getRunStateDirPath,
  getRunStateFilePath,
} from './run-state-helpers';
import { InFlightRunSessionMarkerSchema } from './schemas';

import type {
  InFlightRunSessionMarker,
  InFlightRunSessionMarkerRecord,
  InFlightRunState,
  MarkRunCompletedOptions,
  MarkRunStartedOptions,
  RecoveredRunInfo,
} from './types';

// =============================================================================
// Core Functions
// =============================================================================

/**
 * Mark a run as started by creating a persistent state file.
 *
 * This creates a .factory/run-state/<automationId>.json file that persists
 * across restarts. If the desktop restarts while the run is in progress,
 * this file allows us to detect and recover the interrupted run.
 *
 * @param basePath - Base path containing .factory directory
 * @param options - Run start options
 */
export function markRunStarted(
  basePath: string,
  options: MarkRunStartedOptions
): void {
  const { automationId, runId, startedAt, triggerSource, triggerContext } =
    options;

  const stateDir = getRunStateDirPath(basePath);
  const stateFilePath = getRunStateFilePath(basePath, automationId);

  // Ensure state directory exists
  fs.mkdirSync(stateDir, { recursive: true });

  // Create state object
  const state: InFlightRunState = {
    automationId,
    runId,
    startedAt,
    status: 'in_progress',
    ...(triggerSource && { triggerSource }),
    ...(triggerContext && { triggerContext }),
  };

  // Write state file atomically (write to temp then rename)
  const tempPath = `${stateFilePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tempPath, stateFilePath);

    logInfo('[Automation] Run state marked run started', {
      automationId,
      runId,
    });
  } catch (err) {
    // Clean up temp file if exists
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupErr) {
      // Ignore cleanup errors
      logWarn('[Automation] Run state failed to clean up temp file', {
        cause: cleanupErr,
      });
    }
    throw err;
  }
}

/**
 * Mark a run as completed by removing the state file.
 *
 * This should be called when a run completes (either success or failure).
 * The state file is removed, indicating the run is no longer in-flight.
 *
 * This operation is idempotent - calling it multiple times or when no
 * state file exists is safe.
 *
 * @param basePath - Base path containing .factory directory
 * @param automationId - Automation ID
 * @param runId - Run ID (used for validation logging)
 * @param options - Optional completion details
 */
export function markRunCompleted(
  basePath: string,
  automationId: string,
  runId: string,
  options?: MarkRunCompletedOptions
): void {
  const stateFilePath = getRunStateFilePath(basePath, automationId);

  try {
    // Check if file exists and validate runId
    if (fs.existsSync(stateFilePath)) {
      try {
        const content = fs.readFileSync(stateFilePath, 'utf-8');
        const state = InFlightRunStateSchema.parse(JSON.parse(content));

        // Warn if runId doesn't match (possible inconsistency)
        if (state.runId !== runId) {
          logWarn('[Automation] Run state runId mismatch during completion', {
            automationId,
            runId,
            errorMessage: `Expected runId ${state.runId}, got ${runId}`,
          });
        }
      } catch (readErr) {
        // If we can't read the file, just proceed with deletion
        logWarn(
          '[Automation] Run state failed to read state file during completion',
          {
            cause: readErr,
          }
        );
      }

      fs.unlinkSync(stateFilePath);

      logInfo('[Automation] Run state marked run completed', {
        automationId,
        runId,
        state: options?.status ?? AutomationRunStatus.Success,
      });
    }
  } catch (err) {
    // Log but don't throw - completion tracking should not block the run
    logException(err, '[Automation] Run state failed to remove state file', {
      path: stateFilePath,
    });
  }
}

/**
 * Recover interrupted runs after a restart.
 *
 * This function should be called when the desktop app starts up.
 * It finds any in-flight runs that were interrupted by the restart
 * and marks them as failed with appropriate diagnostic context.
 *
 * @param basePath - Base path containing .factory directory
 * @returns Array of recovered run information
 */
export async function recoverInterruptedRuns(
  basePath: string
): Promise<RecoveredRunInfo[]> {
  const inFlightRuns = getInFlightRuns(basePath);

  if (inFlightRuns.length === 0) {
    return [];
  }

  logInfo('[Automation] Run state found interrupted runs to recover', {
    count: inFlightRuns.length,
  });

  // Import dynamically to avoid circular dependency (once, not in loop)
  const { recordInterruptedRun } = await import('./control-plane');

  // Process all interrupted runs in parallel
  const recoveryResults = await Promise.all(
    inFlightRuns.map(async (run) => {
      const { automationId, runId, startedAt, triggerSource } = run;

      try {
        await recordInterruptedRun(basePath, {
          automationId,
          runId,
          startedAt,
          interruptedAt: new Date().toISOString(),
          reason: 'Desktop restarted while run was in progress',
        });

        // Clear the state file
        clearInFlightRun(basePath, automationId);

        logInfo('[Automation] Run state recovered interrupted run', {
          automationId,
          runId,
        });

        return {
          automationId,
          runId,
          startedAt,
          recoveryReason: 'desktop_restart' as const,
          triggerSource,
        };
      } catch (err) {
        logException(
          err,
          '[Automation] Run state failed to recover interrupted run',
          {
            automationId,
            runId,
          }
        );

        // Still clear the state file to avoid repeated recovery attempts
        clearInFlightRun(basePath, automationId);
        return null;
      }
    })
  );

  // Filter out failed recoveries and return as typed array
  const successfulRecoveries: RecoveredRunInfo[] = [];
  for (const result of recoveryResults) {
    if (result !== null) {
      successfulRecoveries.push(result);
    }
  }
  return successfulRecoveries;
}

// =============================================================================
// Run session markers
// =============================================================================

/**
 * Run session markers, keyed by session id (see
 * {@link InFlightRunSessionMarker}). Env-scoped like the setup markers:
 * `droid` and `droid-dev` on one machine must not report each other's runs.
 * (The heartbeat runner's in-flight files above predate that convention.)
 * A marker that does not parse is removed as well as logged: it can never
 * be reported, and left in place it would be re-read on every start. A
 * marker whose trigger source or execution location this version does not
 * know does parse (the schema reads them as strings): it is a newer daemon's
 * run, kept for that daemon to report (`isReportableRunSessionMarker`).
 */
const runSessions = createMarkerStore<InFlightRunSessionMarkerRecord>({
  dirName: 'run-session-state',
  schema: InFlightRunSessionMarkerSchema,
  dropUnparsable: true,
});

/** Persist the marker for a run session this daemon tracks. */
export function markRunSessionStarted(
  basePath: string,
  marker: InFlightRunSessionMarker
): void {
  runSessions.write(basePath, marker.sessionId, marker);
}

/**
 * Stamp the moment a start found the run interrupted and booked it here, so
 * a later start whose turn it is to deliver the report books nothing again.
 */
export function markRunSessionInterrupted(
  basePath: string,
  marker: InFlightRunSessionMarker,
  interruptedAt: string
): void {
  runSessions.write(basePath, marker.sessionId, { ...marker, interruptedAt });
}

/** Remove a run session's marker; a no-op when there is none. */
export function clearRunSessionMarker(
  basePath: string,
  sessionId: string
): void {
  runSessions.clear(basePath, sessionId);
}

/**
 * Make this process the one that reports a run session's marker, or learn
 * that a live process already is (see `MarkerStore.claim`): every core on
 * one home sweeps the same markers, and two that start after one crash
 * must not both book the run.
 */
export function claimRunSessionMarker(
  basePath: string,
  sessionId: string
): Promise<boolean> {
  return runSessions.claim(basePath, sessionId);
}

/** Give a run session marker's claim back once its report has settled. */
export function releaseRunSessionMarker(
  basePath: string,
  sessionId: string
): Promise<void> {
  return runSessions.release(basePath, sessionId);
}

/**
 * A run session's marker as it is on disk now; undefined once it is gone.
 * Throws for a marker that is there but cannot be read (see
 * `MarkerStore.read`).
 */
export function readRunSessionMarker(
  basePath: string,
  sessionId: string
): InFlightRunSessionMarkerRecord | undefined {
  return runSessions.read(basePath, sessionId);
}

/**
 * Every run session marker on disk, as written. Called once at daemon
 * start, when any marker names a run the previous process never finished.
 */
export function getInFlightRunSessions(
  basePath: string
): InFlightRunSessionMarkerRecord[] {
  return runSessions.list(basePath);
}

/**
 * Whether the daemon that wrote a marker is still running, so the run it
 * names is live rather than interrupted. Markers are shared by every core
 * on one home: a `droid` opened while the Desktop daemon runs an automation
 * starts its own sweep, and nothing but the writer's liveness
 * (`isProcessWriterAlive`) tells its marker from a dead process's. This
 * process's own marker is a run it tracks, never one to recover; one
 * without a pid predates the field and is read as interrupted, as before,
 * and so is one whose pid is not a positive integer (the reader leaves the
 * field unconstrained; zero and negative values address process groups for
 * `kill`, not a writer).
 */
export function isRunSessionMarkerOwnerAlive(
  marker: InFlightRunSessionMarkerRecord
): boolean {
  return (
    marker.pid !== process.pid &&
    isProcessWriterAlive(marker.pid, marker.startedAt)
  );
}

/**
 * Whether this version can report the run a marker names: its trigger
 * source and execution location are ones the report contract knows. A
 * marker that fails this was written by a newer daemon and is left on disk
 * for it; refusing it here is what keeps version skew from reading as a
 * corrupt marker.
 */
export function isReportableRunSessionMarker(
  marker: InFlightRunSessionMarkerRecord
): marker is InFlightRunSessionMarker {
  return (
    isAutomationRunTriggerSource(marker.triggerSource) &&
    AUTOMATION_RUN_EXECUTION_LOCATIONS.some(
      (location) => location === marker.executionLocation
    )
  );
}
