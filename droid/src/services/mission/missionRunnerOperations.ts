import {
  FeatureStatus,
  ProgressLogEntryType,
  MissionState,
  SessionNotificationType,
  type ProgressLogEntry,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { MissionRunner } from '@/services/mission/MissionRunner';
import { requeueFeatureIfInProgress } from '@/services/mission/requeueFeatureIfInProgress';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import { getWorkerSessionIdForFeature } from '@/services/mission/startMissionRunProgress';
import type { Feature, MissionStateFile } from '@/services/mission/types';
import { getSessionService } from '@/services/SessionService';

// Runner instance cache
const runnerInstances = new Map<string, MissionRunner>();
const inFlightPauseOperations = new Map<string, Promise<void>>();

// Refcount of orchestrator turns currently blocked on a user response
// (AskUser questionnaire or a tool permission prompt). While set, the mission
// state file reads AwaitingInput so clients show the run as blocked on the
// user instead of silently active; pauseMissionRunner consults this so an
// interrupt during the wait still lands in Paused, without making a
// planning-idle AwaitingInput mission pausable.
const awaitingUserResponseSessions = new Map<string, number>();
const missionStateTransitions = new Map<string, Promise<unknown>>();

function isAwaitingUserResponse(baseSessionId: string): boolean {
  return (awaitingUserResponseSessions.get(baseSessionId) ?? 0) > 0;
}

// Serialize user-wait and pause transitions with their state-file writes.
// User waits and runner.pause() stay outside the chain.
async function transitionMissionState<T>(
  baseSessionId: string,
  transition: () => Promise<T>
): Promise<T> {
  const previous =
    missionStateTransitions.get(baseSessionId) ?? Promise.resolve();
  const pending = previous.then(transition, transition);
  missionStateTransitions.set(baseSessionId, pending);
  try {
    return await pending;
  } finally {
    if (missionStateTransitions.get(baseSessionId) === pending) {
      missionStateTransitions.delete(baseSessionId);
    }
  }
}

/**
 * @returns the mission base session id when the current process is a mission
 * orchestrator session, undefined otherwise. A side chat carries main's
 * orchestrator tags but must leave main's mission state alone.
 */
function getOrchestratorMissionBaseSessionId(): string | undefined {
  const sessionService = getSessionService();
  const tags = sessionService.getCurrentSessionTags?.() ?? [];
  if (!isMissionOrchestratorSession(tags) || isSideChatSession()) {
    return undefined;
  }
  const baseSessionId =
    sessionService.getDecompMissionId() ?? sessionService.getCurrentSessionId();
  return baseSessionId ?? undefined;
}

/**
 * @returns the mission base session ID when the state was flipped, undefined
 * when the wait should proceed without mission state changes.
 */
async function flipMissionToAwaitingUserInput(): Promise<string | undefined> {
  try {
    const baseSessionId = getOrchestratorMissionBaseSessionId();
    if (!baseSessionId) {
      return undefined;
    }
    return await transitionMissionState(baseSessionId, async () => {
      const count = awaitingUserResponseSessions.get(baseSessionId) ?? 0;
      // Prompts open at the same time share the wait. Only 0 -> 1 writes it.
      if (count > 0) {
        awaitingUserResponseSessions.set(baseSessionId, count + 1);
        return baseSessionId;
      }
      const missionFileService = getMissionFileService(baseSessionId);
      const state = await missionFileService.readState();
      if (state?.state !== MissionState.OrchestratorTurn) {
        return undefined;
      }
      awaitingUserResponseSessions.set(baseSessionId, 1);
      try {
        await missionFileService.updateState({
          state: MissionState.AwaitingInput,
        });
      } catch (error) {
        awaitingUserResponseSessions.delete(baseSessionId);
        throw error;
      }
      return baseSessionId;
    });
  } catch (error) {
    logWarn(
      '[MissionRunner] Failed to flip mission to AwaitingInput for user response wait',
      { cause: error }
    );
    return undefined;
  }
}

async function restoreMissionAfterUserResponse(
  baseSessionId: string
): Promise<void> {
  try {
    await transitionMissionState(baseSessionId, async () => {
      const count = awaitingUserResponseSessions.get(baseSessionId)!;
      if (count > 1) {
        awaitingUserResponseSessions.set(baseSessionId, count - 1);
        return;
      }
      awaitingUserResponseSessions.delete(baseSessionId);
      const missionFileService = getMissionFileService(baseSessionId);
      const state = await missionFileService.readState();
      if (state?.state === MissionState.AwaitingInput) {
        await missionFileService.updateState({
          state: MissionState.OrchestratorTurn,
        });
      }
    });
  } catch (error) {
    logWarn(
      '[MissionRunner] Failed to restore mission state after user response',
      { baseSessionId, cause: error }
    );
  }
}

/**
 * Runs `fn` (a wait on user input: AskUser answers or a permission response)
 * with the mission state flipped to AwaitingInput when the current process is
 * a mission orchestrator session sitting in OrchestratorTurn. Without this, a
 * blocked orchestrator turn looks identical to an active one and the mission
 * appears hung; desktop-attached sessions are reaped by the daemon after
 * prolonged inactivity by design, so the persisted state must reflect that
 * the run is waiting on the user to survive that reap.
 *
 * Restores OrchestratorTurn afterwards unless a concurrent transition (e.g.
 * pause on interrupt) already moved the state on. State bookkeeping failures
 * never fail the wrapped wait.
 */
export async function withMissionAwaitingUserInput<T>(
  fn: () => Promise<T>
): Promise<T> {
  const baseSessionId = await flipMissionToAwaitingUserInput();
  if (!baseSessionId) {
    return fn();
  }
  try {
    return await fn();
  } finally {
    await restoreMissionAfterUserResponse(baseSessionId);
  }
}

function getTimestampMs(timestamp: string | undefined): number | null {
  if (!timestamp) {
    return null;
  }

  const timestampMs = new Date(timestamp).getTime();
  return Number.isNaN(timestampMs) ? null : timestampMs;
}

function getStaleMissionPauseTimestampIso(params: {
  stateUpdatedAt?: string;
  progressLog: ProgressLogEntry[];
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const progressTimestampMs = params.progressLog
    .map((entry) => getTimestampMs(entry.timestamp))
    .filter((timestampMs): timestampMs is number => timestampMs !== null);
  const activeStartTimestampMs = params.progressLog
    .filter(
      (entry) =>
        entry.type === ProgressLogEntryType.MissionRunStarted ||
        entry.type === ProgressLogEntryType.MissionResumed
    )
    .map((entry) => getTimestampMs(entry.timestamp))
    .filter((timestampMs): timestampMs is number => timestampMs !== null);
  const candidateTimestampMs = [
    getTimestampMs(params.stateUpdatedAt),
    ...progressTimestampMs,
  ].filter((timestampMs): timestampMs is number => timestampMs !== null);
  const latestKnownActivityMs =
    candidateTimestampMs.length > 0 ? Math.max(...candidateTimestampMs) : nowMs;
  const latestActiveStartMs =
    activeStartTimestampMs.length > 0
      ? Math.max(...activeStartTimestampMs)
      : latestKnownActivityMs;
  const pauseTimestampMs = Math.min(
    nowMs,
    Math.max(latestActiveStartMs, latestKnownActivityMs)
  );

  return new Date(pauseTimestampMs).toISOString();
}

/**
 * Get or create a MissionRunner for a session
 */
function getMissionRunner(baseSessionId: string): MissionRunner {
  let runner = runnerInstances.get(baseSessionId);
  if (!runner) {
    runner = new MissionRunner(baseSessionId);
    runnerInstances.set(baseSessionId, runner);
  }
  return runner;
}

export function isMissionRunnerActive(baseSessionId: string): boolean {
  return runnerInstances.get(baseSessionId)?.isActive() ?? false;
}

/**
 * Emit the mission completion metrics for a mission that just reached the
 * Completed state. Shared by the start_mission_run executor (runner-driven
 * completion) and the orchestrator turn-end completion path; the attributes
 * must stay identical between the two so dashboards aggregate one series.
 */
export function emitMissionCompletedMetrics(
  state: Pick<MissionStateFile, 'missionId' | 'createdAt'>,
  features: Feature[]
): void {
  // Legacy state files can predate missionId; skip telemetry rather than
  // emit an unattributable completion.
  if (!state.missionId) {
    return;
  }

  const totalFeatures = features.length;
  const completedFeatures = features.filter(
    (f) => f.status === FeatureStatus.Completed
  ).length;

  Metrics.addToCounter(Metric.MISSION_COMPLETED_COUNT, 1, {
    missionTotalFeatures: totalFeatures,
    missionCompletedFeatures: completedFeatures,
  });

  const durationMs = Date.now() - new Date(state.createdAt).getTime();
  if (durationMs >= 0) {
    Metrics.recordHistogram(Metric.MISSION_DURATION_MS, durationMs, {
      missionTotalFeatures: totalFeatures,
    });
  }

  Metrics.recordHistogram(
    Metric.MISSION_FEATURES_COMPLETED,
    completedFeatures,
    {
      missionTotalFeatures: totalFeatures,
    }
  );
}

/**
 * Stamp the mission Completed when the orchestrator ends its turn with every
 * feature completed (or cancelled). The runner intentionally exits in
 * OrchestratorTurn when the final worker requests an orchestrator turn
 * (AC-904), so the terminal transition must happen here — after the
 * orchestrator has finished acting on the final handoff — rather than racing
 * that work inside the runner. Without this, a mission whose orchestrator
 * wraps up without calling start_mission_run again is stranded in
 * OrchestratorTurn forever.
 *
 * A mission that already started a run also completes from AwaitingInput or
 * Planning: those labels can be left behind by a user-input wait that never
 * restored the orchestrator turn (e.g. the session was reaped mid-wait), and a
 * fully delivered mission must not stay uncompletable because of a stale label.
 *
 * State bookkeeping failures never fail the caller (agent loop teardown).
 *
 * @returns true when the mission transitioned to Completed.
 */
export async function completeMissionAtOrchestratorTurnEnd(): Promise<boolean> {
  try {
    const baseSessionId = getOrchestratorMissionBaseSessionId();
    if (!baseSessionId) {
      return false;
    }
    if (isMissionRunnerActive(baseSessionId)) {
      return false;
    }
    const missionFileService = getMissionFileService(baseSessionId);
    if (!(await missionFileService.missionExists())) {
      return false;
    }
    const state = await missionFileService.readState();
    if (!state) {
      return false;
    }
    const isCompletableState =
      state.state === MissionState.OrchestratorTurn ||
      ((state.state === MissionState.AwaitingInput ||
        state.state === MissionState.Planning) &&
        (await missionFileService.hasMissionRunStarted()));
    if (!isCompletableState) {
      return false;
    }

    // areAllFeaturesCompleted() is vacuously true for an empty feature list,
    // which must not complete the mission.
    const features = (await missionFileService.readFeatures())?.features ?? [];
    const allDone =
      features.length > 0 &&
      (await missionFileService.areAllFeaturesCompleted());
    if (!allDone) {
      return false;
    }

    await missionFileService.updateState({ state: MissionState.Completed });
    logInfo(
      '[MissionRunner] Orchestrator turn ended with all features completed; mission marked Completed',
      { baseSessionId }
    );

    emitMissionCompletedMetrics(state, features);

    return true;
  } catch (error) {
    logWarn(
      '[MissionRunner] Failed to complete mission at orchestrator turn end',
      { cause: error }
    );
    return false;
  }
}

/**
 * Start the mission runner for a session and wait for completion
 * Called by start_mission_run executor
 * @param baseSessionId The session ID to run the mission for
 * @param abortSignal Abort signal to enable cancellation from tool execution
 * @param resumeWorkerSessionId Optional paused worker session to resume
 * @param resumeMessageToWorker Optional orchestrator message delivered to the resumed worker
 */
export async function startMissionRunner(
  baseSessionId: string,
  abortSignal: AbortSignal,
  resumeWorkerSessionId?: string,
  resumeMessageToWorker?: string
): Promise<void> {
  const runner = getMissionRunner(baseSessionId);
  try {
    // Wait for runner to complete (blocking for prototype)
    await runner.start(
      abortSignal,
      resumeWorkerSessionId,
      resumeMessageToWorker
    );
  } finally {
    if (!runner.isActive() && runnerInstances.get(baseSessionId) === runner) {
      runnerInstances.delete(baseSessionId);
    }
  }
}

/**
 * Pause the mission runner for a session (graceful stop with state preservation)
 * @internal
 */
export async function pauseMissionRunner(baseSessionId: string): Promise<void> {
  const existingPauseOperation = inFlightPauseOperations.get(baseSessionId);
  if (existingPauseOperation) {
    return existingPauseOperation;
  }

  const pauseOperation = (async () => {
    const missionFileService = getMissionFileService(baseSessionId);

    const runner = runnerInstances.get(baseSessionId);
    if (runner) {
      // Runner's pause() method handles state update and log entry
      await runner.pause();
    }

    await transitionMissionState(baseSessionId, async () => {
      // Fallback: if the runner isn't started (or has already exited), we still want
      // interrupt_session to reliably transition a running mission into a paused
      // state so the UI can re-enable chat.
      const exists = await missionFileService.missionExists();
      if (!exists) {
        return;
      }

      const state = await missionFileService.readState();
      if (!state) {
        return;
      }

      // A mission interrupted mid-planning has no run to pause or resume, so it
      // moves to AwaitingInput (idle, waiting for the user) instead of Paused.
      // The next user turn transitions it back to Planning (ensurePlanningState).
      if (state.state === MissionState.Planning) {
        await missionFileService.updateState({
          state: MissionState.AwaitingInput,
        });
        return;
      }

      // Only pause mission states that can transition into a user-paused state.
      // AwaitingInput is pausable only while an orchestrator turn is blocked on
      // a user response (see withMissionAwaitingUserInput); a planning-idle
      // AwaitingInput mission has no run to pause.
      if (
        state.state !== MissionState.Initializing &&
        state.state !== MissionState.Running &&
        state.state !== MissionState.OrchestratorTurn &&
        !(
          state.state === MissionState.AwaitingInput &&
          isAwaitingUserResponse(baseSessionId)
        )
      ) {
        return;
      }

      const inProgressFeature = await missionFileService.getInProgressFeature();
      const currentFeatureId = inProgressFeature?.id ?? null;
      const currentWorkerSessionId =
        getWorkerSessionIdForFeature(inProgressFeature);

      if (currentWorkerSessionId) {
        try {
          // Best-effort: do not await daemon RPC here. If the daemon is wedged,
          // awaiting can hang the CLI and prevent the mission from being marked Paused.
          void Promise.resolve(
            getTuiDaemonAdapter().interruptSession(currentWorkerSessionId)
          ).catch((error) => {
            logWarn(
              '[pauseMissionRunner] Failed to interrupt worker session (async)',
              {
                workerSessionId: currentWorkerSessionId,
                cause: error,
              }
            );
          });
        } catch (error) {
          logWarn(
            '[pauseMissionRunner] Failed to interrupt worker session (sync)',
            {
              workerSessionId: currentWorkerSessionId,
              cause: error,
            }
          );
        }

        try {
          await missionFileService.appendProgressLog({
            timestamp: new Date().toISOString(),
            type: ProgressLogEntryType.WorkerPaused,
            workerSessionId: currentWorkerSessionId,
            featureId: currentFeatureId ?? undefined,
          });
        } catch (error) {
          logWarn('[pauseMissionRunner] Failed to log WorkerPaused', {
            workerSessionId: currentWorkerSessionId,
            cause: error,
          });
        }
      }

      try {
        await missionFileService.appendProgressLog({
          timestamp: new Date().toISOString(),
          type: ProgressLogEntryType.MissionPaused,
        });
      } catch (error) {
        logWarn('[pauseMissionRunner] Failed to log MissionPaused', {
          cause: error,
        });
        throw error;
      }

      // Set state to paused — feature/worker tracking lives in features.json
      await missionFileService.updateState({
        state: MissionState.Paused,
      });
    });
  })();

  inFlightPauseOperations.set(baseSessionId, pauseOperation);
  try {
    await pauseOperation;
  } finally {
    if (inFlightPauseOperations.get(baseSessionId) === pauseOperation) {
      inFlightPauseOperations.delete(baseSessionId);
    }
  }
}

/**
 * Recover a mission that was persisted as running/initializing even though the
 * controlling TUI process has been reloaded.
 *
 * This preserves worker/feature tracking so a subsequent start_mission_run can
 * auto-resume the worker if it is still available.
 */
export async function reconcileMissionStateAfterSessionLoad(
  baseSessionId: string
): Promise<boolean> {
  const missionFileService = getMissionFileService(baseSessionId);

  const exists = await missionFileService.missionExists();
  if (!exists) {
    return false;
  }

  const state = await missionFileService.readState();
  if (!state) {
    return false;
  }

  if (
    state.state !== MissionState.Running &&
    state.state !== MissionState.Initializing &&
    state.state !== MissionState.OrchestratorTurn
  ) {
    return false;
  }

  const progressLog = await missionFileService.readProgressLog();
  const pausedAtIso = getStaleMissionPauseTimestampIso({
    stateUpdatedAt: state.updatedAt,
    progressLog,
  });

  try {
    await missionFileService.appendProgressLog({
      timestamp: pausedAtIso,
      type: ProgressLogEntryType.MissionPaused,
    });
  } catch (error) {
    logWarn(
      '[reconcileMissionStateAfterSessionLoad] Failed to log MissionPaused',
      {
        baseSessionId,
        cause: error,
      }
    );
    return false;
  }

  await missionFileService.updateState({
    state: MissionState.Paused,
  });

  const reconciledFeature = await missionFileService.getInProgressFeature();
  const reconciledFeatureId = reconciledFeature?.id ?? null;
  const reconciledWorkerSessionId =
    getWorkerSessionIdForFeature(reconciledFeature);

  logInfo(
    '[reconcileMissionStateAfterSessionLoad] Reconciled stale mission state on session load',
    {
      baseSessionId,
      state: state.state,
      ...(reconciledWorkerSessionId
        ? { workerSessionId: reconciledWorkerSessionId }
        : {}),
      ...(reconciledFeatureId ? { featureId: reconciledFeatureId } : {}),
    }
  );

  return true;
}

/**
 * Kill a worker session (different from pause - the feature is requeued, not preserved for resume).
 * Called when user explicitly kills a worker from the UI.
 */
export async function killWorkerSession({
  missionId,
  workerSessionId,
}: {
  missionId: string;
  workerSessionId: string;
}): Promise<void> {
  const missionFileService = getMissionFileService(missionId);

  const exists = await missionFileService.missionExists();
  if (!exists) {
    return;
  }

  const state = await missionFileService.readState();
  if (!state) {
    return;
  }

  // Log WorkerFailed with "killed by user" reason
  await missionFileService.appendProgressLog({
    timestamp: new Date().toISOString(),
    type: ProgressLogEntryType.WorkerFailed,
    workerSessionId,
    spawnId: `killed_${workerSessionId}`,
    reason: 'Killed by user',
  });

  // Notify frontend that worker is completed (so it can update the workers list)
  agentEventBus.emit(AgentEvent.ProjectNotification, {
    notification: {
      type: SessionNotificationType.MISSION_WORKER_COMPLETED,
      workerSessionId,
      exitCode: 1, // Non-zero exit code to indicate killed
    },
  });

  // Derive current feature from features.json
  const killFeatureId =
    (await missionFileService.getInProgressFeature())?.id ?? null;

  // Requeue the feature to Pending so orchestrator can assign a new worker
  if (killFeatureId) {
    await requeueFeatureIfInProgress({
      missionFileService,
      featureId: killFeatureId,
      workerSessionId,
    });
  }

  // Set state to OrchestratorTurn
  await missionFileService.updateState({
    state: MissionState.OrchestratorTurn,
  });

  // Interrupt the worker session
  // Note: The orchestrator is interrupted directly by the handler (handleKillWorkerSession)
  // since it's in the same process and going through daemon RPC causes issues
  try {
    // Best-effort: do not await daemon RPC. If the daemon is wedged,
    // awaiting can hang the UI action.
    void Promise.resolve(
      getTuiDaemonAdapter().closeSession(workerSessionId)
    ).catch((error) => {
      logWarn('[killWorkerSession] Failed to close worker session (async)', {
        workerSessionId,
        cause: error,
      });
    });
  } catch (error) {
    logWarn('[killWorkerSession] Failed to close worker session (sync)', {
      workerSessionId,
      cause: error,
    });
  }

  logInfo('[killWorkerSession] Worker killed and feature requeued', {
    workerSessionId,
    featureId: killFeatureId ?? undefined,
  });
}
