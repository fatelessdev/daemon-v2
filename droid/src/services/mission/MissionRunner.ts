import { v4 as uuidv4 } from 'uuid';

import { SESSION_TAG_MISSION_WORKER } from '@factory/common/session';
import {
  DaemonSpecificNotificationType,
  type DaemonSessionNotification,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidErrorType,
  FeatureStatus,
  MissionPauseReason,
  ProgressLogEntryType,
  MissionState,
  SessionNotificationType,
  WorkerFailureReason,
  type ProgressLogEntry,
  type WorkerCompletedEntry,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable } from '@factory/environment';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
} from '@factory/logging';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { HandoffOutcome } from '@/services/mission/enums';
import {
  deriveCompletionOutcome,
  emitHandoffOutcome,
} from '@/services/mission/handoffOutcome';
import {
  acquireMissionFileService,
  getMissionFileService,
  MissionFileService,
} from '@/services/mission/MissionFileService';
import { getWorkerBootstrapPrompt } from '@/services/mission/prompts';
import { requeueFeatureIfInProgress } from '@/services/mission/requeueFeatureIfInProgress';
import {
  getEffectiveMaxFeatureAttempts,
  getFeatureAttemptCount,
} from '@/services/mission/retryBudget';
import { getWorkerSessionIdForFeature } from '@/services/mission/startMissionRunProgress';
import type { Feature, WorkerResult } from '@/services/mission/types';
import { WorkerStallWatchdog } from '@/services/mission/WorkerStallWatchdog';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  SKILL_NAME_SCRUTINY_VALIDATOR,
  SKILL_NAME_USER_TESTING_VALIDATOR,
  VALIDATION_SKILL_NAMES,
} from '@/skills/builtin/constants';
import { getMissionRoleFromSkillName } from '@/telemetry/customer/missionMetrics';
import { clampReasoningEffortForModel } from '@/utils/modelUtils';

const MISSION_HEARTBEAT_INTERVAL_MS = 3 * 60 * 1000;
const DEFAULT_MISSION_WORKER_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

function getMissionWorkerInactivityTimeoutMs(): number {
  const raw =
    process.env[EnvironmentVariable.MISSION_WORKER_INACTIVITY_TIMEOUT_MS];
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return DEFAULT_MISSION_WORKER_INACTIVITY_TIMEOUT_MS;
}

const MISSION_WORKER_INACTIVITY_TIMEOUT_MS =
  getMissionWorkerInactivityTimeoutMs();

/**
 * Kept above the daemon's worker inactivity timeout so the daemon's own
 * SESSION_INACTIVITY cleanup gets first shot; this only fires when that
 * signal was defeated (e.g. a child left wedged by laptop sleep).
 */
const MISSION_WORKER_START_STALL_TIMEOUT_MS =
  MISSION_WORKER_INACTIVITY_TIMEOUT_MS + 5 * 60 * 1000;

/**
 * MissionRunner - Deterministic loop that spawns worker sessions
 *
 * This is NOT an LLM component. It's deterministic code that:
 * 1. Spawns a worker session via `droid exec`
 * 2. Waits for completion
 * 3. Reads the updated state from files
 * 4. Decides whether to continue, return to orchestrator, or complete
 */
class MissionRunner {
  private baseSessionId: string;

  private missionFileService: MissionFileService;

  private isRunning = false;

  /** The current run may still be unwinding after pause clears isRunning. */
  private activeRunPromise: Promise<void> | null = null;

  private abortSignal: AbortSignal | null = null;

  private wakeWorkerCompletionWaiter: (() => void) | null = null;

  private readonly workerStartStallTimeoutMs: number;

  constructor(
    baseSessionId: string,
    options?: { workerStartStallTimeoutMs?: number }
  ) {
    this.baseSessionId = baseSessionId;
    this.missionFileService = getMissionFileService(baseSessionId);
    this.workerStartStallTimeoutMs =
      options?.workerStartStallTimeoutMs ??
      MISSION_WORKER_START_STALL_TIMEOUT_MS;
  }

  isActive(): boolean {
    return this.isRunning;
  }

  private async refreshMissionRuntimeCustomModels(): Promise<string> {
    const settingsService = getSettingsService() as {
      getCustomModels?: () => unknown;
      getAuxiliaryModelEntries?: ReturnType<
        typeof getSettingsService
      >['getAuxiliaryModelEntries'];
    };
    const maybeCustomModels = settingsService.getCustomModels?.();
    const customModels = Array.isArray(maybeCustomModels)
      ? maybeCustomModels
      : [];

    return await this.missionFileService.writeRuntimeCustomModels(
      customModels as Parameters<
        MissionFileService['writeRuntimeCustomModels']
      >[0],
      settingsService.getAuxiliaryModelEntries?.() ?? []
    );
  }

  /**
   * Start the runner loop
   * @param abortSignal Abort signal for cancellation. When aborted, the runner calls pause() for graceful shutdown.
   * @param resumeWorkerSessionId Optional session ID of a paused worker to resume instead of spawning a new one.
   * @param resumeMessageToWorker Optional orchestrator message delivered to the resumed worker.
   */
  async start(
    abortSignal: AbortSignal,
    resumeWorkerSessionId?: string,
    resumeMessageToWorker?: string
  ): Promise<void> {
    while (this.activeRunPromise) {
      if (this.isRunning) {
        logInfo('[MissionRunner] Already running, ignoring start request');
        return;
      }

      logInfo('[MissionRunner] Waiting for paused run to settle before start');
      await this.activeRunPromise.catch(() => undefined);
    }

    // Check if already aborted before starting
    if (abortSignal?.aborted) {
      logInfo('[MissionRunner] Abort signal already aborted, not starting');
      return;
    }

    const missionFileServiceOwner = acquireMissionFileService(
      this.baseSessionId
    );
    this.missionFileService = missionFileServiceOwner.service;
    try {
      const runPromise = this.run(
        abortSignal,
        resumeWorkerSessionId,
        resumeMessageToWorker
      );
      this.activeRunPromise = runPromise;
      try {
        await runPromise;
      } finally {
        if (this.activeRunPromise === runPromise) {
          this.activeRunPromise = null;
        }
      }
    } finally {
      await missionFileServiceOwner.release();
    }
  }

  private async run(
    abortSignal: AbortSignal,
    resumeWorkerSessionId?: string,
    resumeMessageToWorker?: string
  ): Promise<void> {
    this.isRunning = true;
    this.abortSignal = abortSignal;

    logInfo('[MissionRunner] Starting for session', {
      baseSessionId: this.baseSessionId,
      ...(resumeWorkerSessionId ? { resumeWorkerSessionId } : {}),
    });

    // Only clean up orphaned workers if we're NOT resuming
    // If resuming, the "orphaned" worker is the one we want to continue
    if (!resumeWorkerSessionId) {
      await this.cleanupOrphanedWorker();
    }

    // Set up pause on SIGINT (Ctrl+C)
    const pauseHandler = async () => {
      logInfo('[MissionRunner] Received interrupt signal, pausing...');
      await this.pause();
    };
    // Hosted agents receive cancellation through their owning host. They must
    // not each intercept a process-wide signal and pause unrelated missions.
    const ownsProcessSignals = !getAgentRuntimeScope();
    if (ownsProcessSignals) process.on('SIGINT', pauseHandler);

    try {
      await this.runLoop(resumeWorkerSessionId, resumeMessageToWorker);
    } finally {
      if (ownsProcessSignals) process.off('SIGINT', pauseHandler);
      this.isRunning = false;
      this.abortSignal = null;
    }
  }

  /**
   * Clean up orphaned worker process if one exists from a previous crash
   */
  private async cleanupOrphanedWorker(): Promise<void> {
    const inProgressFeature =
      await this.missionFileService.getInProgressFeature();
    const featureId = inProgressFeature?.id ?? null;
    const currentWorkerSessionId =
      getWorkerSessionIdForFeature(inProgressFeature);

    if (!currentWorkerSessionId) {
      return;
    }

    const workerSessionId = currentWorkerSessionId;

    logInfo('[MissionRunner] Found orphaned worker, attempting cleanup', {
      workerSessionId,
    });

    void Promise.resolve(
      getTuiDaemonAdapter().closeSession(workerSessionId)
    ).catch(() => {
      logWarn('[MissionRunner] Failed to close orphaned Session', {
        sessionId: workerSessionId,
      });
    });

    try {
      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        workerSessionId,
        spawnId: `orphan_${workerSessionId}`,
        exitCode: undefined,
        reason: 'orphan_cleanup',
      });
    } catch {
      // Best effort
    }

    // Variant B (collapsed) handoff outcome: orphan cleanup is a crash
    // branch (worker terminated without ever producing a WorkerCompleted
    // entry). VAL-M3A-005.
    emitHandoffOutcome(HandoffOutcome.Crash);

    try {
      await requeueFeatureIfInProgress({
        missionFileService: this.missionFileService,
        featureId,
        workerSessionId,
      });
    } catch {
      // Best effort
    }
  }

  /**
   * Pause the mission (graceful stop of orchestrator and worker)
   *
   * - Stops the orchestrator loop
   * - Interrupts the worker session
   * - Feature stays InProgress
   * - Current worker session remains discoverable from features.json
   * - WorkerPaused entry is logged
   */
  async pause(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    logInfo('[MissionRunner] Pausing mission');

    // Mark as not running so the loop exits
    this.isRunning = false;
    this.wakeWorkerCompletionWaiter?.();

    const inProgressFeature =
      await this.missionFileService.getInProgressFeature();
    const featureId = inProgressFeature?.id ?? null;
    const workerSessionId = getWorkerSessionIdForFeature(inProgressFeature);

    if (workerSessionId) {
      void Promise.resolve(
        getTuiDaemonAdapter().interruptSession(workerSessionId)
      ).catch((error) => {
        logException(
          error,
          '[MissionRunner] Failed to interrupt worker session during pause',
          {
            workerSessionId,
          }
        );
      });

      try {
        await this.missionFileService.appendProgressLog({
          timestamp: new Date().toISOString(),
          type: ProgressLogEntryType.WorkerPaused,
          workerSessionId,
          featureId: featureId ?? undefined,
        });
      } catch (error) {
        logException(error, '[MissionRunner] Failed to log WorkerPaused', {
          workerSessionId,
          featureId: featureId ?? undefined,
        });
      }
    }

    // DO NOT requeue the feature - keep it InProgress
    // Worker/feature tracking now lives in features.json, not state.json

    // Log the pause before changing state so consumers can close the active
    // interval from the progress log when they observe the paused state.
    await this.missionFileService.appendProgressLog({
      timestamp: new Date().toISOString(),
      type: ProgressLogEntryType.MissionPaused,
    });

    // Set state to paused but preserve worker/feature tracking for resume
    await this.missionFileService.updateState({
      state: MissionState.Paused,
      // Feature stays InProgress in features.json for resume
    });
  }

  /**
   * Main runner loop
   * @param resumeWorkerSessionId Optional session ID of a paused worker to resume on first iteration
   * @param resumeMessageToWorker Optional orchestrator message delivered to the resumed worker
   */
  private async runLoop(
    resumeWorkerSessionId?: string,
    resumeMessageToWorker?: string
  ): Promise<void> {
    let pendingResumeSessionId = resumeWorkerSessionId;
    let pendingResumeMessageToWorker = resumeMessageToWorker;
    while (this.isRunning) {
      // Check if abort signal was triggered - if so, pause gracefully
      if (this.abortSignal?.aborted) {
        logInfo('[MissionRunner] Abort signal detected, pausing');
        await this.pause();
        break;
      }
      // Read current state
      const state = await this.missionFileService.readState();
      if (!this.isRunning) {
        break;
      }
      if (!state) {
        logInfo('[MissionRunner] No state file found, stopping');
        break;
      }

      // Check state transitions
      if (state.state === MissionState.Completed) {
        // Defensive: treat Completed as terminal ONLY if there are truly no
        // pending features. This prevents the runner from stopping if another
        // process (or an older worker tool implementation) marked the mission
        // completed before validation features were injected.
        const pendingFeature =
          await this.missionFileService.getNextPendingFeature();
        if (!this.isRunning) {
          break;
        }
        if (pendingFeature) {
          logWarn(
            '[MissionRunner] State is Completed but pending features exist; resuming',
            { featureId: pendingFeature.id }
          );
          await this.missionFileService.updateState({
            state: MissionState.Running,
          });
          continue;
        }

        const allComplete =
          await this.missionFileService.areAllFeaturesCompleted();
        if (!this.isRunning) {
          break;
        }
        if (!allComplete) {
          logWarn(
            '[MissionRunner] State is Completed but mission is not fully complete; resuming'
          );
          await this.missionFileService.updateState({
            state: MissionState.Running,
          });
          continue;
        }

        logInfo('[MissionRunner] Mission completed');
        break;
      }

      if (state.state === MissionState.Paused) {
        logInfo('[MissionRunner] Mission paused, stopping runner');
        break;
      }

      if (state.state === MissionState.OrchestratorTurn) {
        logInfo('[MissionRunner] Orchestrator turn, stopping runner');
        break;
      }

      if (state.state !== MissionState.Running) {
        logInfo('[MissionRunner] Unexpected state, stopping', {
          state: state.state,
        });
        break;
      }

      // Level-triggered milestone-validation sweep (AC-992). Injection is
      // normally edge-triggered right after a worker completes a milestone's
      // last implementation feature, but that edge is lost when the runner is
      // not observing at that moment (app closed, pause racing the
      // completion, crash), and nothing re-fires it while later milestones
      // still have pending features. Re-checking every iteration guarantees
      // a missed milestone gets its validators injected on the next resume;
      // the MilestoneValidationTriggered markers keep this idempotent.
      await this.checkAllMilestonesForValidation();
      if (!this.isRunning) {
        break;
      }

      // Check if we should resume a paused worker (only when explicitly requested)
      const inProgressFeature =
        await this.missionFileService.getInProgressFeature();
      if (!this.isRunning) {
        break;
      }
      const derivedFeatureId = inProgressFeature?.id ?? null;
      const derivedWorkerSessionId =
        getWorkerSessionIdForFeature(inProgressFeature);

      if (pendingResumeSessionId && derivedFeatureId) {
        // Preemption check: if a pending feature was inserted above the
        // in-progress feature, abandon the paused worker and run the
        // higher-priority feature instead.
        const featuresFile = await this.missionFileService.readFeatures();
        if (!this.isRunning) {
          break;
        }
        if (featuresFile) {
          const features = featuresFile.features;
          const inProgressIdx = features.findIndex(
            (f) => f.id === derivedFeatureId
          );
          const firstPendingIdx = features.findIndex(
            (f) => f.status === FeatureStatus.Pending
          );

          if (
            firstPendingIdx !== -1 &&
            inProgressIdx !== -1 &&
            firstPendingIdx < inProgressIdx
          ) {
            logInfo(
              '[MissionRunner] Preempting paused worker: pending feature exists above in-progress feature',
              {
                featureId: derivedFeatureId,
                newId: features[firstPendingIdx]!.id,
              }
            );

            await requeueFeatureIfInProgress({
              missionFileService: this.missionFileService,
              featureId: derivedFeatureId,
              workerSessionId: derivedWorkerSessionId,
            });
            if (!this.isRunning) {
              break;
            }

            pendingResumeSessionId = undefined;
            pendingResumeMessageToWorker = undefined;
            continue;
          }
        }

        const requestedWorkerSessionId = pendingResumeSessionId;
        const workerToResume =
          derivedWorkerSessionId ?? requestedWorkerSessionId;
        const messageToWorker = pendingResumeMessageToWorker;
        // Clear so we don't try again on next iteration
        pendingResumeSessionId = undefined;
        pendingResumeMessageToWorker = undefined;

        if (derivedWorkerSessionId !== requestedWorkerSessionId) {
          logWarn(
            '[MissionRunner] Resume session mismatch, using tracked worker',
            {
              sessionId: requestedWorkerSessionId,
              workerSessionId: derivedWorkerSessionId,
            }
          );
        }

        logInfo('[MissionRunner] Resuming monitoring of existing worker', {
          workerSessionId: workerToResume,
        });
        const result = await this.resumeWorker(workerToResume, messageToWorker);

        if (!this.isRunning) {
          break;
        }

        if (this.abortSignal?.aborted) {
          logInfo('[MissionRunner] Aborted during worker resume, pausing');
          await this.pause();
          break;
        }

        // Check for milestone completion
        if (result.featureId) {
          await this.checkMilestoneCompletionAndInjectValidation(
            result.featureId
          );
        }
        if (!this.isRunning) {
          break;
        }

        // Handle worker result.
        // missionPaused must be checked FIRST so we don't clobber the
        // Paused state that the failure handler just wrote (e.g. an
        // unrecoverable 402) by setting OrchestratorTurn here.
        if (result.missionPaused) {
          logInfo(
            '[MissionRunner] Mission paused by failure handler during resume, stopping loop',
            { featureId: result.featureId }
          );
          break;
        }

        // An orchestrator-turn request outranks a drained feature queue:
        // stamping Completed here would clobber the OrchestratorTurn the
        // worker's end_feature_run just wrote while the orchestrator still
        // has handoff items to act on (AC-904).
        if (result.returnToOrchestrator || !result.success) {
          await this.missionFileService.updateState({
            state: MissionState.OrchestratorTurn,
          });
          logInfo('[MissionRunner] Resumed worker returned to orchestrator');
          break;
        }

        // Check if all features are now complete
        const allComplete =
          await this.missionFileService.areAllFeaturesCompleted();
        if (!this.isRunning) {
          break;
        }
        if (allComplete) {
          await this.missionFileService.updateState({
            state: MissionState.Completed,
          });
          logInfo('[MissionRunner] All features completed (after resume)');
          break;
        }

        logInfo('[MissionRunner] Resumed worker completed, continuing');
        continue;
      }

      // Check if there are pending features
      const nextFeature = await this.missionFileService.getNextPendingFeature();
      if (!this.isRunning) {
        break;
      }
      if (!nextFeature) {
        // The loop-top milestone-validation sweep already ran this iteration,
        // so an empty queue here means there is truly nothing left to inject
        // (including for milestones whose features were cancelled rather than
        // completed via worker).
        const allComplete =
          await this.missionFileService.areAllFeaturesCompleted();
        if (!this.isRunning) {
          break;
        }
        if (allComplete) {
          await this.missionFileService.updateState({
            state: MissionState.Completed,
          });
          logInfo(
            '[MissionRunner] All features completed (no pending features)'
          );
        } else {
          await this.missionFileService.updateState({
            state: MissionState.OrchestratorTurn,
          });
          logInfo(
            '[MissionRunner] No pending features but mission not complete, returning to orchestrator'
          );
        }
        break;
      }

      // Spawn a worker session
      logInfo('[MissionRunner] Spawning worker for next feature');
      const result = await this.spawnWorker();

      if (!this.isRunning) {
        break;
      }

      if (this.abortSignal?.aborted) {
        logInfo('[MissionRunner] Aborted during worker execution, pausing');
        await this.pause();
        break;
      }

      // Check for milestone completion regardless of returnToOrchestrator.
      // Must happen BEFORE the all-complete early-exit so we can inject
      // validation even when the worker just finished the final milestone.
      if (result.featureId) {
        await this.checkMilestoneCompletionAndInjectValidation(
          result.featureId
        );
      }
      if (!this.isRunning) {
        break;
      }

      // Handle worker result
      // missionPaused must be checked FIRST so we don't clobber the
      // Paused state that the failure handler just wrote (e.g. an
      // unrecoverable 402) by setting OrchestratorTurn here.
      if (result.missionPaused) {
        logInfo(
          '[MissionRunner] Mission paused by failure handler, stopping loop',
          { featureId: result.featureId }
        );
        break;
      }

      // An orchestrator-turn request outranks a drained feature queue:
      // stamping Completed here would clobber the OrchestratorTurn the
      // worker's end_feature_run just wrote while the orchestrator still
      // has handoff items to act on (AC-904).
      if (result.returnToOrchestrator) {
        await this.missionFileService.updateState({
          state: MissionState.OrchestratorTurn,
        });
        logInfo('[MissionRunner] Worker requested orchestrator, stopping');
        break;
      }

      if (!result.success) {
        // Worker failed - return to orchestrator
        await this.missionFileService.updateState({
          state: MissionState.OrchestratorTurn,
        });
        logInfo('[MissionRunner] Worker failed, returning to orchestrator');
        break;
      }

      // Check if all features are now complete (worker may have completed work)
      const allComplete =
        await this.missionFileService.areAllFeaturesCompleted();
      if (!this.isRunning) {
        break;
      }
      if (allComplete) {
        await this.missionFileService.updateState({
          state: MissionState.Completed,
        });
        logInfo('[MissionRunner] All features completed (after worker)');
        break;
      }

      logInfo('[MissionRunner] Worker completed successfully, continuing');
    }

    logInfo('[MissionRunner] Loop ended');
  }

  /**
   * Check if a completed feature's milestone is now fully implemented,
   * and if so, inject the validation features:
   *   1. scrutiny-validator (serial) - runs validators, spawns review subagents, synthesizes
   *   2. user-testing-validator (serial) - determines testable assertions, runs tests, synthesizes
   *
   * Both validators are single features that spawn subagents via Task tool internally.
   */
  private async checkMilestoneCompletionAndInjectValidation(
    completedFeatureId: string
  ): Promise<void> {
    const completedFeature =
      await this.missionFileService.getFeature(completedFeatureId);
    const rawMilestone = completedFeature?.milestone;
    // Nullish check first so falsy-but-coercible values (e.g. `0`) still
    // trigger milestone validation. A truthy check would skip them.
    if (rawMilestone === undefined || rawMilestone === null) {
      return;
    }
    if (typeof rawMilestone !== 'string' && typeof rawMilestone !== 'number') {
      return;
    }

    // Defensive coercion: older CLI builds (and occasional LLM-authored
    // edits) can leave `milestone` as a number on disk. `normalizeFeature`
    // canonicalises the on-disk value to a string at the read boundary, but
    // we coerce again here as a belt-and-braces step so downstream template
    // interpolation, MissionFileService lookups, and the
    // MilestoneValidationTriggered progress-log entry (which requires
    // `z.string()`) all see the canonical form even if a caller constructs
    // a Feature directly.
    const milestone = String(rawMilestone);
    if (milestone.trim().length === 0) {
      return;
    }

    // Check if all implementation features in this milestone are complete
    const isComplete =
      await this.missionFileService.isMilestoneImplementationComplete(
        milestone
      );
    if (!isComplete) {
      return;
    }

    const alreadyPlanned =
      await this.missionFileService.hasValidationPlannerRun(milestone);
    if (alreadyPlanned) {
      return;
    }

    // User testing validator (runs after scrutiny)
    const userTestingFeatureId = `${SKILL_NAME_USER_TESTING_VALIDATOR}-${milestone}`;
    const userTestingFeature: Feature = {
      id: userTestingFeatureId,
      description: `User testing validation for milestone "${milestone}". Determines testable assertions from features' fulfills field, sets up environment, spawns flow validator subagents, synthesizes results. Always returns to orchestrator.`,
      skillName: SKILL_NAME_USER_TESTING_VALIDATOR,
      preconditions: [
        `All implementation features for milestone "${milestone}" are complete`,
      ],
      expectedBehavior: [
        'Testable assertions determined from fulfills mapping',
        'Environment set up (services started, data seeded)',
        'Flow validator subagents spawned and completed',
        'Results synthesized, validation-state.json updated',
      ],
      milestone,
      status: FeatureStatus.Pending,
      workerSessionIds: [],
    };

    // Scrutiny validator (runs first)
    const scrutinyFeatureId = `${SKILL_NAME_SCRUTINY_VALIDATOR}-${milestone}`;
    const scrutinyFeature: Feature = {
      id: scrutinyFeatureId,
      description: `Scrutiny validation for milestone "${milestone}". Runs test suite, typecheck, and lint. Spawns review subagents for each completed feature. Synthesizes findings. Always returns to orchestrator.`,
      skillName: SKILL_NAME_SCRUTINY_VALIDATOR,
      preconditions: [
        `All implementation features for milestone "${milestone}" are complete`,
      ],
      expectedBehavior: [
        'Validators pass (test, typecheck, lint)',
        'Review subagents spawned for each feature',
        'Findings synthesized into scrutiny report',
      ],
      milestone,
      status: FeatureStatus.Pending,
      workerSessionIds: [],
    };

    const missionSettings =
      await this.missionFileService.readEffectiveModelSettings();
    const { skipScrutiny, skipUserTesting } = missionSettings;
    const validationMarkerFeatureId =
      skipScrutiny && skipUserTesting
        ? `validation-skipped-${milestone}`
        : !skipScrutiny
          ? scrutinyFeatureId
          : userTestingFeatureId;

    // If both are skipped, record the milestone-level marker but don't inject features.
    if (skipScrutiny && skipUserTesting) {
      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.MilestoneValidationTriggered,
        milestone,
        featureId: validationMarkerFeatureId,
      });
      logInfo(
        '[MissionRunner] Milestone complete, skipping all validation (experimental)',
        { milestone }
      );
      return;
    }

    // Insert in reverse order (each at top) so execution order is:
    // scrutiny-validator -> user-testing-validator
    // Skip ids that already exist: a crash between these inserts and the
    // marker append below leaves injected features without a marker, and the
    // next check would otherwise inject duplicates.
    if (
      !skipUserTesting &&
      !(await this.missionFileService.getFeature(userTestingFeatureId))
    ) {
      await this.missionFileService.insertFeatureAtTop(userTestingFeature);
    }
    if (
      !skipScrutiny &&
      !(await this.missionFileService.getFeature(scrutinyFeatureId))
    ) {
      await this.missionFileService.insertFeatureAtTop(scrutinyFeature);
    }

    await this.missionFileService.appendProgressLog({
      timestamp: new Date().toISOString(),
      type: ProgressLogEntryType.MilestoneValidationTriggered,
      milestone,
      featureId: validationMarkerFeatureId,
    });

    logInfo(
      '[MissionRunner] Milestone complete, injected validation features',
      {
        milestone,
        featureId: validationMarkerFeatureId,
        newId: skipUserTesting ? '(skipped)' : userTestingFeatureId,
        entryId: skipScrutiny ? '(skipped)' : scrutinyFeatureId,
      }
    );
  }

  /**
   * Check all milestones for validation injection.
   *
   * Runs at the top of every runner-loop iteration so injection is
   * level-triggered rather than relying solely on the per-feature check that
   * fires when a worker completes a feature. That edge can be missed when the
   * runner is not observing the completion (app closed, pause racing the
   * completion, crash) or when features were cancelled rather than completed
   * via worker; this sweep guarantees the milestone's validators are injected
   * on the next iteration or resume instead of never (AC-992). Idempotent via
   * the MilestoneValidationTriggered progress-log markers.
   */
  private async checkAllMilestonesForValidation(): Promise<void> {
    const milestones = await this.missionFileService.getAllMilestones();

    for (const milestone of milestones) {
      // Find any completed feature in this milestone to use as trigger
      const features =
        await this.missionFileService.getMilestoneFeatures(milestone);
      const completedFeature = features.find(
        (f) => f.status === FeatureStatus.Completed
      );
      if (completedFeature) {
        await this.checkMilestoneCompletionAndInjectValidation(
          completedFeature.id
        );
      }
    }
  }

  /** The worker/validator models and efforts this mission's workers run on. */
  private async readWorkerModelSettings() {
    const settings = await this.missionFileService.readEffectiveModelSettings();
    return (
      (await getSessionService().upgradeLegacyMissionModelSettings(settings)) ??
      settings
    );
  }

  private async persistWorkerSessionId(params: {
    workerSessionId: string;
    spawnId: string;
    featureId: string;
    modelId?: string;
    substitutedFromModelId?: string;
  }): Promise<void> {
    const now = new Date().toISOString();

    await this.missionFileService.appendProgressLog({
      timestamp: now,
      type: ProgressLogEntryType.WorkerStarted,
      workerSessionId: params.workerSessionId,
      spawnId: params.spawnId,
      featureId: params.featureId,
      ...(params.modelId !== undefined && { modelId: params.modelId }),
      ...(params.substitutedFromModelId !== undefined && {
        substitutedFromModelId: params.substitutedFromModelId,
      }),
    });
  }

  /**
   * Pause the mission because the given feature has exhausted its worker-attempt
   * budget. The feature is intentionally left Pending (not cancelled) so that
   * resuming the mission - which grants a fresh attempt budget - lets it run
   * again. Returns a WorkerResult flagged `missionPaused` so the runner loop
   * stops without re-spawning another worker.
   */
  private async pauseMissionForExhaustedFeature(params: {
    feature: Feature;
    attempts: number;
    maxAttempts: number;
    spawnId: string;
  }): Promise<WorkerResult> {
    const { feature, attempts, maxAttempts, spawnId } = params;

    const reason = `Feature "${feature.id}" exceeded the maximum of ${maxAttempts} worker attempts (${attempts} attempts made) and kept failing. Mission paused so the failure can be reviewed.`;

    logWarn('[MissionRunner] Feature exceeded max attempts, pausing mission', {
      featureId: feature.id,
      attempt: attempts,
      maxAttempts,
    });

    try {
      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        spawnId,
        reason,
      });
      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.MissionPaused,
        pauseReason: MissionPauseReason.FeatureRetryLimitExceeded,
      });
      await this.missionFileService.updateState({
        state: MissionState.Paused,
      });
    } catch (error) {
      logWarn('[MissionRunner] Failed to persist pause for exhausted feature', {
        featureId: feature.id,
        cause: error,
      });
    }

    // Variant B (collapsed) handoff outcome: a feature that exhausted its
    // attempt budget never produced a successful WorkerCompleted entry.
    emitHandoffOutcome(HandoffOutcome.Failure);

    return {
      success: false,
      returnToOrchestrator: false,
      featureId: feature.id,
      message: `Mission paused: ${reason} The user can resume the mission to grant this feature a fresh attempt budget; they can also consider rescoping or removing the feature if it cannot pass.`,
      missionPaused: true,
    };
  }

  /**
   * Spawn a worker session via factoryd so desktop can stream output.
   * Feature is selected BEFORE spawning and injected into the worker's initial message.
   */
  private async spawnWorker(): Promise<WorkerResult> {
    const spawnId = `worker_${uuidv4().slice(0, 8)}`;

    // Select the next feature BEFORE spawning the worker
    const nextFeature = await this.missionFileService.getNextPendingFeature();
    if (!nextFeature) {
      return {
        success: false,
        returnToOrchestrator: true,
        message: 'No pending features available',
      };
    }

    // If the next feature has exhausted its worker-attempt budget, pause the
    // mission instead of re-spawning. A perpetually-failing feature can't loop
    // forever and burn workers; the user is told what went wrong and resuming
    // grants the feature a fresh attempt budget so it can run again.
    const attempts = getFeatureAttemptCount(nextFeature);
    const missionState = await this.missionFileService.readState();
    const maxAttempts = getEffectiveMaxFeatureAttempts(
      nextFeature.id,
      missionState
    );
    if (attempts >= maxAttempts) {
      return await this.pauseMissionForExhaustedFeature({
        feature: nextFeature,
        attempts,
        maxAttempts,
        spawnId,
      });
    }

    // Determine model based on feature's skill
    const isValidationWorker = VALIDATION_SKILL_NAMES.includes(
      nextFeature.skillName
    );
    const missionSettings = await this.readWorkerModelSettings();

    let workerModel = isValidationWorker
      ? missionSettings.validationWorkerModel
      : missionSettings.workerModel;
    let workerReasoningEffort = isValidationWorker
      ? missionSettings.validationWorkerReasoningEffort
      : missionSettings.workerReasoningEffort;

    // The mission's model snapshot is frozen at launch, so an org policy
    // tightened mid-mission (or a snapshot from before creation-time policy
    // enforcement) can pin a now-blocked model. Spawning with it would fail
    // every attempt until the budget pauses the mission, so re-validate here
    // (with a rate-limited org re-pull, AC-847) and substitute the first
    // allowed model when the pinned one stays blocked.
    let substitutedFromModelId: string | undefined;
    if (workerModel) {
      const coerced =
        await getSettingsService().coerceModelToOrgPolicyWithRefresh(
          workerModel,
          isValidationWorker ? 'validation_worker' : 'worker'
        );
      if (coerced.substitutedFrom !== undefined) {
        substitutedFromModelId = coerced.substitutedFrom;
        workerModel = coerced.modelId;
        if (workerReasoningEffort !== undefined) {
          workerReasoningEffort = clampReasoningEffortForModel(
            coerced.modelId,
            workerReasoningEffort
          );
        }
      }

      // Coercion returns the original model when no allowed replacement
      // exists; spawning with it would burn the attempt budget on workers
      // that die with no diagnostic, so fail the spawn with a reason instead.
      const validation = getSettingsService().validateModelAccess(workerModel);
      if (!validation.allowed) {
        const reason = `${
          isValidationWorker ? 'Validation worker' : 'Worker'
        } model "${workerModel}" is not available on this instance and no allowed replacement model is configured. ${validation.reason ?? ''}`.trim();
        await this.missionFileService.appendProgressLog({
          timestamp: new Date().toISOString(),
          type: ProgressLogEntryType.WorkerFailed,
          spawnId,
          reason,
        });
        emitHandoffOutcome(HandoffOutcome.Crash);
        return {
          success: false,
          returnToOrchestrator: true,
          featureId: nextFeature.id,
          message: reason,
        };
      }
    }

    const state = await this.missionFileService.readState();
    const missionId = state?.missionId;
    if (!missionId) {
      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        spawnId,
        reason: 'Missing missionId in state.json',
      });

      // Variant B (collapsed) handoff outcome: missing missionId is a
      // crash branch (we never spawned a worker). VAL-M3A-005.
      emitHandoffOutcome(HandoffOutcome.Crash);

      return {
        success: false,
        returnToOrchestrator: true,
        message: 'Missing missionId in state.json',
      };
    }

    // Use working directory from mission state (set during propose_mission)
    // Fall back to current cwd for backward compatibility with existing missions
    const workerCwd = state.workingDirectory ?? getAgentWorkingDirectory();

    let workerSessionId: string | null = null;
    try {
      const runtimeSettingsPath =
        await this.refreshMissionRuntimeCustomModels();

      workerSessionId = await getTuiDaemonAdapter().spawnWorkerSession({
        cwd: workerCwd,
        baseSessionId: this.baseSessionId,
        modelId: workerModel,
        interactionMode: DroidInteractionMode.Auto,
        autonomyLevel: AutonomyLevel.High,
        reasoningEffort: workerReasoningEffort,
        inactivityTimeoutMs: MISSION_WORKER_INACTIVITY_TIMEOUT_MS,
        runtimeSettingsPath,
        tags: [{ name: 'exec' }, { name: SESSION_TAG_MISSION_WORKER }],
      });

      if (!workerSessionId) {
        throw new Error('workerSessionId missing from spawn_worker_session');
      }
      const activeWorkerSessionId = workerSessionId;
      if (!this.isRunning) {
        await this.closeWorkerSessionAfterFailedDispatch(activeWorkerSessionId);
        return {
          success: false,
          returnToOrchestrator: true,
          featureId: nextFeature.id,
          message: 'Worker spawn interrupted',
        };
      }

      // Mark feature as in_progress BEFORE sending user message
      await this.missionFileService.updateFeature(nextFeature.id, {
        status: FeatureStatus.InProgress,
        workerSessionIds: [
          ...(nextFeature.workerSessionIds ?? []),
          activeWorkerSessionId,
        ],
        currentWorkerSessionId: activeWorkerSessionId,
        completedWorkerSessionId: null,
      });

      // Log feature selection
      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerSelectedFeature,
        workerSessionId: activeWorkerSessionId,
        featureId: nextFeature.id,
      });

      await this.persistWorkerSessionId({
        workerSessionId: activeWorkerSessionId,
        spawnId,
        featureId: nextFeature.id,
        modelId: workerModel,
        substitutedFromModelId,
      });

      const role = getMissionRoleFromSkillName(nextFeature.skillName);
      Metrics.addToCounter(Metric.MISSION_WORKER_STARTED_COUNT, 1, {
        missionRole: role,
        missionFeatureId: nextFeature.id,
        missionSkillName: nextFeature.skillName,
        ...(nextFeature.milestone
          ? { missionMilestone: nextFeature.milestone }
          : {}),
        missionWorkerSessionId: activeWorkerSessionId,
        modelId: workerModel,
        reasoningEffort: workerReasoningEffort,
      });

      // Check if this is the first worker ever spawned for this mission
      const allFeatures = await this.missionFileService.readFeatures();
      const allWorkerSessionIds = (allFeatures?.features ?? []).flatMap(
        (f) => f.workerSessionIds ?? []
      );
      if (
        allWorkerSessionIds.length <= 1 &&
        typeof state?.createdAt === 'string'
      ) {
        const timeToFirstWorkerMs =
          Date.now() - new Date(state.createdAt).getTime();
        if (timeToFirstWorkerMs >= 0) {
          Metrics.recordHistogram(
            Metric.MISSION_TIME_TO_FIRST_WORKER_MS,
            timeToFirstWorkerMs
          );
        }
      }

      // Create worker prompt with assigned feature
      const workerPrompt = getWorkerBootstrapPrompt(
        this.missionFileService.getMissionDir(),
        nextFeature,
        activeWorkerSessionId
      );

      logInfo('[MissionRunner] Worker spawned with pre-assigned feature', {
        featureId: nextFeature.id,
        workerSessionId: activeWorkerSessionId,
      });

      return await this.waitForWorkerCompletion(
        activeWorkerSessionId,
        nextFeature.id,
        workerPrompt
      );
    } catch (error) {
      if (this.abortSignal?.aborted) {
        return {
          success: false,
          returnToOrchestrator: true,
          message: 'Aborted while spawning worker',
        };
      }

      const errorMessage =
        error instanceof Error ? error.message : String(error);

      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        workerSessionId: workerSessionId ?? undefined,
        spawnId,
        reason: `Spawn error: ${errorMessage}`,
      });

      // Variant B (collapsed) handoff outcome: spawn error is a crash
      // branch (worker session never came online). VAL-M3A-005.
      emitHandoffOutcome(HandoffOutcome.Crash);

      if (workerSessionId) {
        await this.closeWorkerSessionAfterFailedDispatch(workerSessionId);
      }

      // Best-effort: if we already marked the feature in-progress, requeue it.
      try {
        await requeueFeatureIfInProgress({
          missionFileService: this.missionFileService,
          featureId: nextFeature.id,
          workerSessionId,
        });
      } catch {
        // Best effort
      }

      return {
        success: false,
        returnToOrchestrator: true,
        message: `Worker spawn error: ${errorMessage}`,
      };
    }
  }

  /**
   * Resume a previously paused worker session.
   * Sends a message to the existing session with a system reminder to continue.
   * @param messageToWorker Optional orchestrator message conveying changes made
   * while the worker was paused (resumed workers do not reread shared state).
   */
  private async resumeWorker(
    workerSessionId: string,
    messageToWorker?: string
  ): Promise<WorkerResult> {
    const featureId =
      (await this.missionFileService.getInProgressFeature())?.id ?? null;

    if (!featureId) {
      logWarn('[MissionRunner] No in-progress feature found for resume', {
        workerSessionId,
      });
      return {
        success: false,
        returnToOrchestrator: true,
        message: 'No feature ID found for resumed worker',
      };
    }

    logInfo('[MissionRunner] Resuming worker session', {
      workerSessionId,
      featureId,
    });

    // First load the session to restore its state
    try {
      const runtimeSettingsPath =
        await this.refreshMissionRuntimeCustomModels();
      await getTuiDaemonAdapter().loadSession({
        sessionId: workerSessionId,
        runtimeSettingsPath,
        autoRejectPermissionRequests: true,
      });
      logInfo('[MissionRunner] Loaded worker session', { workerSessionId });
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      logWarn('[MissionRunner] Failed to load worker session for resume', {
        workerSessionId,
        cause: error,
      });

      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        workerSessionId,
        spawnId: `resume_${workerSessionId}`,
        reason: `Load session error: ${errorMessage}`,
      });

      // Variant B (collapsed) handoff outcome: failed to reload an
      // existing worker session is a crash branch. VAL-M3A-005.
      emitHandoffOutcome(HandoffOutcome.Crash);

      await this.closeWorkerSessionAfterFailedDispatch(workerSessionId);

      // Requeue feature so it can be retried with a fresh worker
      await requeueFeatureIfInProgress({
        missionFileService: this.missionFileService,
        featureId,
        workerSessionId,
      });

      return {
        success: false,
        returnToOrchestrator: true,
        featureId,
        message: `Worker load session error: ${errorMessage}`,
      };
    }

    // Send a message to resume the worker with system reminder
    const orchestratorMessageSection = messageToWorker
      ? `

<system-reminder> The orchestrator has resumed your run with the following message: </system-reminder>

${messageToWorker}`
      : '';

    const resumeMessage = `<system-reminder>
You were interrupted mid-work. Continue where you left off.

IMPORTANT: Before continuing:
1. Check the current state of the codebase (git status, check modified files)
2. Review what you have already implemented
3. Continue from where you left off

Do NOT start from scratch - continue your existing work.${orchestratorMessageSection}
</system-reminder>

[continue working on the feature]`;

    try {
      return await this.waitForWorkerCompletion(
        workerSessionId,
        featureId,
        resumeMessage
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      logWarn('[MissionRunner] Failed to resume worker session', {
        workerSessionId,
        cause: error,
      });

      await this.missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        workerSessionId,
        spawnId: `resume_${workerSessionId}`,
        reason: `Resume error: ${errorMessage}`,
      });

      // Variant B (collapsed) handoff outcome: failed to send the resume
      // user message is a crash branch (worker is dead-on-arrival).
      // VAL-M3A-005.
      emitHandoffOutcome(HandoffOutcome.Crash);

      await this.closeWorkerSessionAfterFailedDispatch(workerSessionId);

      // Requeue feature so it can be retried with a fresh worker
      await requeueFeatureIfInProgress({
        missionFileService: this.missionFileService,
        featureId,
        workerSessionId,
      });

      return {
        success: false,
        returnToOrchestrator: true,
        featureId,
        message: `Worker resume error: ${errorMessage}`,
      };
    }
  }

  private async closeWorkerSessionAfterFailedDispatch(
    workerSessionId: string
  ): Promise<void> {
    try {
      await getTuiDaemonAdapter().closeSession(workerSessionId);
    } catch (error) {
      logWarn(
        '[MissionRunner] Failed to close worker session after dispatch failure',
        {
          workerSessionId,
          cause: error,
        }
      );
    }
  }

  /**
   * Wait for a worker session to complete.
   * Shared by spawnWorker and resumeWorker.
   */
  private async waitForWorkerCompletion(
    workerSessionId: string,
    featureId: string,
    initialUserMessage?: string
  ): Promise<WorkerResult> {
    let lastHeartbeatAt = Date.now();
    let daemonFailureResult: WorkerResult | null = null;
    let workerCompletionResult: WorkerResult | null = null;
    let workerCompletionHandled = false;
    let daemonFailureInFlight = false;
    let isWaitingForWorker = true;
    let wakeWaiter: (() => void) | null = null;
    const stallWatchdog = new WorkerStallWatchdog(
      this.workerStartStallTimeoutMs
    );

    const hasTerminalWaitCondition = (): boolean =>
      !this.isRunning ||
      this.abortSignal?.aborted === true ||
      daemonFailureResult !== null ||
      workerCompletionResult !== null;

    const wake = (): void => {
      const resolve = wakeWaiter;
      wakeWaiter = null;
      resolve?.();
    };
    this.wakeWorkerCompletionWaiter = wake;

    const waitForWakeOrTimeout = async (ms: number): Promise<void> => {
      if (hasTerminalWaitCondition()) {
        return;
      }

      await new Promise<void>((resolve) => {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        let done: () => void;

        const cleanup = () => {
          if (timeoutId) {
            clearTimeout(timeoutId);
          }
          if (wakeWaiter === done) {
            wakeWaiter = null;
          }
          this.abortSignal?.removeEventListener('abort', done);
        };

        done = () => {
          cleanup();
          resolve();
        };

        wakeWaiter = done;
        this.abortSignal?.addEventListener('abort', done, { once: true });
        if (hasTerminalWaitCondition()) {
          done();
          return;
        }
        timeoutId = setTimeout(done, ms);
      });
    };

    const findWorkerCompletedEntry =
      async (): Promise<WorkerCompletedEntry | null> => {
        try {
          const progressLog = await this.missionFileService.readProgressLog();
          return (
            progressLog.find(
              (entry): entry is WorkerCompletedEntry =>
                entry.type === ProgressLogEntryType.WorkerCompleted &&
                entry.workerSessionId === workerSessionId
            ) ?? null
          );
        } catch (error) {
          logWarn(
            '[MissionRunner] Failed to read progress log for worker completion',
            { workerSessionId, cause: error }
          );
          return null;
        }
      };

    const completeWorkerFromProgressLog = async (): Promise<boolean> => {
      if (workerCompletionHandled || daemonFailureResult) {
        return workerCompletionHandled;
      }

      const completed = await findWorkerCompletedEntry();
      if (!completed) {
        return false;
      }

      if (workerCompletionHandled || daemonFailureResult) {
        return workerCompletionHandled;
      }
      workerCompletionHandled = true;

      await this.recordWorkerCompletionMetrics(completed);

      // Close the worker session via daemon so the process is terminated
      // cleanly (isClosing=true prevents a spurious PROCESS_EXIT_ERROR).
      // Best-effort: don't await — the orchestrator should not block on this.
      void Promise.resolve(
        getTuiDaemonAdapter().closeSession(workerSessionId)
      ).catch((error) => {
        logWarn('[MissionRunner] Failed to close completed worker session', {
          workerSessionId,
          cause: error,
        });
      });

      agentEventBus.emit(AgentEvent.ProjectNotification, {
        notification: {
          type: SessionNotificationType.MISSION_WORKER_COMPLETED,
          workerSessionId,
          exitCode: completed.exitCode,
        },
      });

      workerCompletionResult = {
        success:
          completed.successState === 'success' &&
          completed.returnToOrchestrator === false,
        returnToOrchestrator:
          completed.returnToOrchestrator ||
          completed.successState === 'failure',
        featureId: completed.featureId,
      };
      wake();
      return true;
    };

    const progressLogContainsUnrecoverableUsage402 = (
      progressLog: ProgressLogEntry[]
    ): boolean =>
      progressLog.some(
        (entry) =>
          entry.type === ProgressLogEntryType.WorkerFailed &&
          entry.workerSessionId === workerSessionId &&
          entry.failureReason === WorkerFailureReason.UnrecoverableUsage402
      );

    /**
     * Auto-pause the mission when this worker has signalled an unrecoverable
     * 402. Idempotent: only writes the pause state + log entry once per
     * `waitForWorkerCompletion` call (guarded by `daemonFailureResult`).
     *
     * Note we run this from BOTH worker progress notifications and daemon
     * terminal notifications so the auto-pause fires when either signal wins.
     */
    const triggerUnrecoverableUsage402Pause = async (): Promise<void> => {
      if (daemonFailureResult || daemonFailureInFlight) {
        return;
      }
      daemonFailureInFlight = true;
      try {
        logInfo(
          '[MissionRunner] Worker hit unrecoverable 402; pausing mission',
          { workerSessionId, featureId }
        );

        try {
          await this.missionFileService.appendProgressLog({
            timestamp: new Date().toISOString(),
            type: ProgressLogEntryType.MissionPaused,
            pauseReason: MissionPauseReason.UnrecoverableUsage402,
          });
        } catch (error) {
          logWarn(
            '[MissionRunner] Failed to log MissionPaused after unrecoverable 402',
            { workerSessionId, cause: error }
          );
          return;
        }

        try {
          await this.missionFileService.updateState({
            state: MissionState.Paused,
          });
        } catch (error) {
          logWarn(
            '[MissionRunner] Failed to set state=Paused after unrecoverable 402',
            { workerSessionId, cause: error }
          );
        }

        // Best-effort: close the worker session so the daemon doesn't keep
        // a zombie session around after the worker signalled a terminal 402.
        void Promise.resolve(
          getTuiDaemonAdapter().closeSession(workerSessionId)
        ).catch(() => undefined);

        daemonFailureResult = {
          success: false,
          returnToOrchestrator: false,
          featureId,
          message: 'Mission paused: usage limit reached.',
          missionPaused: true,
        };
        wake();
      } finally {
        daemonFailureInFlight = false;
      }
    };

    /**
     * Returns true when this worker session has already appended a
     * WorkerFailed entry tagged with `UnrecoverableUsage402` to the mission
     * progress log (signalling that AgentLoop hit a 402 it could not
     * transparently recover from). When true, the MissionRunner must
     * auto-pause the mission instead of requeuing the feature.
     */
    const hasUnrecoverableUsage402Signal = async (): Promise<boolean> => {
      try {
        const log = await this.missionFileService.readProgressLog();
        return log.some(
          (entry) =>
            entry.type === ProgressLogEntryType.WorkerFailed &&
            entry.workerSessionId === workerSessionId &&
            entry.failureReason === WorkerFailureReason.UnrecoverableUsage402
        );
      } catch (error) {
        logWarn(
          '[MissionRunner] Failed to read progress log for 402 signal check',
          { workerSessionId, cause: error }
        );
        return false;
      }
    };

    /**
     * Reason string from the worker-recorded `ExitedWithoutHandoff`
     * WorkerFailed entry for this worker session, if one exists. The
     * delegated worker writes that entry itself just before self-exiting
     * with code 0 after ending its turn without calling end_feature_run
     * (AC-902), so the runner must not double-log or classify it as a
     * process crash.
     */
    const findWorkerNoHandoffFailureReason = async (): Promise<
      string | null
    > => {
      try {
        const log = await this.missionFileService.readProgressLog();
        const entry = log.find(
          (e) =>
            e.type === ProgressLogEntryType.WorkerFailed &&
            e.workerSessionId === workerSessionId &&
            e.failureReason === WorkerFailureReason.ExitedWithoutHandoff
        );
        return entry?.type === ProgressLogEntryType.WorkerFailed
          ? entry.reason
          : null;
      } catch (error) {
        logWarn(
          '[MissionRunner] Failed to read progress log for no-handoff check',
          { workerSessionId, cause: error }
        );
        return null;
      }
    };

    const handleDaemonWorkerFailure = async (params: {
      reason: string;
      spawnId: string;
      /** Absent when the failure was inferred (stall watchdog) rather than signalled by the daemon. */
      notification?: DaemonSessionNotification['params']['notification'];
    }): Promise<void> => {
      if (
        !isWaitingForWorker ||
        workerCompletionHandled ||
        daemonFailureResult ||
        daemonFailureInFlight
      ) {
        return;
      }

      if (await completeWorkerFromProgressLog()) {
        return;
      }

      // Auto-pause path: if the worker pre-flagged an unrecoverable 402,
      // skip the requeue + WorkerFailed-from-daemon + return-to-orchestrator
      // dance and put the mission into Paused so the orchestrator does not
      // immediately respawn another worker that would hit the same 402.
      // The worker has already written its own WorkerFailed entry tagged
      // with `failureReason: UnrecoverableUsage402`, so we don't double-log.
      if (await hasUnrecoverableUsage402Signal()) {
        await triggerUnrecoverableUsage402Pause();
        return;
      }

      // No-handoff self-exit path (AC-902): the worker already recorded a
      // structured WorkerFailed entry before exiting cleanly. Skip the
      // duplicate append and emit the dedicated outcome instead of Crash so
      // model-behavior failures stay distinguishable from process crashes.
      const noHandoffReason = await findWorkerNoHandoffFailureReason();
      // Progress snapshots and daemon terminal events may race across the
      // reads above. Claim recovery only after rechecking the current waiter.
      if (
        !isWaitingForWorker ||
        workerCompletionHandled ||
        daemonFailureResult ||
        daemonFailureInFlight
      ) {
        return;
      }
      if (noHandoffReason) {
        daemonFailureInFlight = true;
        try {
          emitHandoffOutcome(HandoffOutcome.ExitedWithoutHandoff);

          try {
            await requeueFeatureIfInProgress({
              missionFileService: this.missionFileService,
              featureId,
              workerSessionId,
            });
          } catch (error) {
            logWarn(
              '[MissionRunner] Failed to requeue feature after no-handoff exit',
              { featureId, workerSessionId, cause: error }
            );
          }

          daemonFailureResult = {
            success: false,
            returnToOrchestrator: true,
            featureId,
            message: noHandoffReason,
          };
          wake();
        } finally {
          daemonFailureInFlight = false;
        }
        return;
      }

      daemonFailureInFlight = true;
      try {
        try {
          await this.missionFileService.appendProgressLog({
            timestamp: new Date().toISOString(),
            type: ProgressLogEntryType.WorkerFailed,
            workerSessionId,
            spawnId: params.spawnId,
            reason: params.reason,
          });
        } catch (error) {
          logWarn(
            '[MissionRunner] Failed to log WorkerFailed from daemon event',
            {
              workerSessionId,
              type: params.notification?.type,
              cause: error,
            }
          );
        }

        // Variant B (collapsed) handoff outcome: daemon-driven worker
        // termination (inactivity timeout, PROCESS_EXIT_ERROR) is a crash
        // branch — worker died without producing a WorkerCompleted entry.
        // VAL-M3A-005.
        emitHandoffOutcome(HandoffOutcome.Crash);

        try {
          await requeueFeatureIfInProgress({
            missionFileService: this.missionFileService,
            featureId,
            workerSessionId,
          });
        } catch (error) {
          logWarn(
            '[MissionRunner] Failed to requeue feature from daemon event',
            {
              featureId,
              workerSessionId,
              type: params.notification?.type,
              cause: error,
            }
          );
        }

        daemonFailureResult = {
          success: false,
          returnToOrchestrator: true,
          featureId,
          message: params.reason,
        };
        wake();
      } finally {
        daemonFailureInFlight = false;
      }
    };

    const unsubscribeFromWorkerSessionNotifications =
      getTuiDaemonAdapter().subscribeToSessionNotifications(
        workerSessionId,
        async (notification) => {
          stallWatchdog.disarm();
          switch (notification.type) {
            case SessionNotificationType.MISSION_WORKER_COMPLETED: {
              if (notification.workerSessionId !== workerSessionId) {
                return;
              }

              await completeWorkerFromProgressLog();
              return;
            }

            case SessionNotificationType.MISSION_STATE_CHANGED:
            case SessionNotificationType.MISSION_FEATURES_CHANGED: {
              agentEventBus.emit(AgentEvent.ProjectNotification, {
                notification,
              });
              return;
            }

            case SessionNotificationType.MISSION_PROGRESS_ENTRY: {
              agentEventBus.emit(AgentEvent.ProjectNotification, {
                notification,
              });

              if (
                progressLogContainsUnrecoverableUsage402(
                  notification.progressLog
                )
              ) {
                await triggerUnrecoverableUsage402Pause();
                return;
              }

              const noHandoffFailure = notification.progressLog.find(
                (entry) =>
                  entry.type === ProgressLogEntryType.WorkerFailed &&
                  entry.workerSessionId === workerSessionId &&
                  entry.failureReason ===
                    WorkerFailureReason.ExitedWithoutHandoff
              );
              if (
                noHandoffFailure?.type === ProgressLogEntryType.WorkerFailed
              ) {
                // Hosted workers terminate without a PROCESS_EXIT_ERROR.
                // Reuse persisted failure classification and requeue handling.
                await handleDaemonWorkerFailure({
                  reason: noHandoffFailure.reason,
                  spawnId: noHandoffFailure.spawnId,
                  notification,
                });
              }
              return;
            }

            default:
              break;
          }

          if (
            notification.type ===
            DaemonSpecificNotificationType.SESSION_INACTIVITY
          ) {
            const reason =
              'Worker session cleaned up by daemon after inactivity timeout.';
            await handleDaemonWorkerFailure({
              reason,
              spawnId: `daemon_inactivity_${workerSessionId}`,
              notification,
            });
            return;
          }

          if (
            notification.type === SessionNotificationType.ERROR &&
            notification.errorType === DroidErrorType.PROCESS_EXIT_ERROR
          ) {
            // The worker self-exits after completing its turn (process.exit(0)
            // in streamingJsonRpcExecRunner). If a WorkerCompleted entry
            // already exists in the progress log, this exit is expected and
            // should not be treated as a failure.
            if (await completeWorkerFromProgressLog()) {
              logInfo(
                '[MissionRunner] Ignoring PROCESS_EXIT_ERROR for already-completed worker',
                { workerSessionId }
              );
              return;
            }

            const reason = `Worker process exited unexpectedly: ${notification.message}`;
            await handleDaemonWorkerFailure({
              reason,
              spawnId: `daemon_process_exit_${workerSessionId}`,
              notification,
            });
          }
        }
      );

    try {
      if (hasTerminalWaitCondition()) {
        void Promise.resolve(
          getTuiDaemonAdapter().interruptSession(workerSessionId)
        ).catch((error) => {
          logWarn(
            '[MissionRunner] Failed to interrupt worker with terminal wait condition',
            {
              workerSessionId,
              cause: error,
            }
          );
        });
        return {
          success: false,
          returnToOrchestrator: true,
          featureId,
          message: 'Worker interrupted',
        };
      }

      if (initialUserMessage !== undefined) {
        await getTuiDaemonAdapter().addUserMessage({
          sessionId: workerSessionId,
          text: initialUserMessage,
        });
        stallWatchdog.restart();
      }

      while (this.isRunning && !this.abortSignal?.aborted) {
        if (daemonFailureResult) {
          return daemonFailureResult;
        }

        if (workerCompletionResult) {
          return workerCompletionResult;
        }

        const now = Date.now();

        if (now - lastHeartbeatAt >= MISSION_HEARTBEAT_INTERVAL_MS) {
          lastHeartbeatAt = now;
          agentEventBus.emit(AgentEvent.ProjectNotification, {
            notification: {
              type: SessionNotificationType.MISSION_HEARTBEAT,
              timestamp: new Date(now).toISOString(),
            },
          });
          // Keep state.json updatedAt fresh so the mission is not
          // considered stale while a long-running worker is active.
          await this.missionFileService.updateState({});
        }

        if (stallWatchdog.tripIfSilent(now)) {
          logWarn(
            '[MissionRunner] Worker produced no signal after start/resume; treating as stalled',
            { workerSessionId, featureId }
          );

          // The daemon escalates an unacknowledged interrupt to process
          // termination, so this reaps the wedged worker.
          void Promise.resolve(
            getTuiDaemonAdapter().interruptSession(workerSessionId)
          ).catch((error) => {
            logWarn('[MissionRunner] Failed to interrupt stalled worker', {
              workerSessionId,
              cause: error,
            });
          });

          await handleDaemonWorkerFailure({
            reason: `Worker session produced no output within ${Math.round(
              this.workerStartStallTimeoutMs / 60000
            )} minutes of start/resume; treated as stalled.`,
            spawnId: `worker_stall_${workerSessionId}`,
          });
          continue;
        }

        let msUntilNextWake = Math.max(
          0,
          MISSION_HEARTBEAT_INTERVAL_MS - (Date.now() - lastHeartbeatAt)
        );
        const msUntilStallDeadline = stallWatchdog.msUntilDeadline();
        if (msUntilStallDeadline !== null) {
          msUntilNextWake = Math.min(msUntilNextWake, msUntilStallDeadline);
        }
        await waitForWakeOrTimeout(msUntilNextWake);
      }
    } finally {
      isWaitingForWorker = false;
      if (this.wakeWorkerCompletionWaiter === wake) {
        this.wakeWorkerCompletionWaiter = null;
      }
      unsubscribeFromWorkerSessionNotifications();
    }

    // Best-effort: don't await; runner should be able to return promptly on abort.
    void Promise.resolve(
      getTuiDaemonAdapter().interruptSession(workerSessionId)
    ).catch((error) => {
      logWarn('[MissionRunner] Failed to interrupt worker session on abort', {
        workerSessionId,
        cause: error,
      });
    });

    return {
      success: false,
      returnToOrchestrator: true,
      message: 'Worker interrupted',
    };
  }

  private async recordWorkerCompletionMetrics(
    completed: WorkerCompletedEntry
  ): Promise<void> {
    // Emit the Variant B (collapsed) handoff-outcome signal first so the
    // metric fires even if any of the downstream metric writes throw.
    // `deriveCompletionOutcome` enforces the success → incomplete-handoff
    // collapse rules pinned in `library/architecture.md` and returns one of
    // 'success' | 'partial' | 'failure' | 'incomplete-handoff' (crash is
    // emitted from the WorkerFailed call sites only).
    emitHandoffOutcome(deriveCompletionOutcome(completed));

    try {
      const [feature, missionSettings] = await Promise.all([
        this.missionFileService.getFeature(completed.featureId),
        this.readWorkerModelSettings(),
      ]);

      const role = getMissionRoleFromSkillName(feature?.skillName);
      const modelId =
        role === 'validation_worker'
          ? missionSettings.validationWorkerModel
          : missionSettings.workerModel;
      const reasoningEffort =
        role === 'validation_worker'
          ? missionSettings.validationWorkerReasoningEffort
          : missionSettings.workerReasoningEffort;

      Metrics.addToCounter(Metric.MISSION_WORKER_COMPLETED_COUNT, 1, {
        missionRole: role,
        missionWorkerSessionId: completed.workerSessionId,
        missionFeatureId: completed.featureId,
        ...(feature?.skillName ? { missionSkillName: feature.skillName } : {}),
        ...(feature?.milestone ? { missionMilestone: feature.milestone } : {}),
        missionSuccessState: completed.successState,
        ...(modelId ? { modelId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });

      const { derivedWorkerStates } =
        await this.missionFileService.readProgressLogWithDerivedWorkerStatesOrThrow();
      const startedAt =
        derivedWorkerStates[completed.workerSessionId]?.startedAt;
      if (!startedAt) {
        return;
      }

      const durationMs =
        new Date(completed.timestamp).getTime() - new Date(startedAt).getTime();
      if (durationMs < 0) {
        return;
      }

      Metrics.recordHistogram(Metric.MISSION_WORKER_DURATION_MS, durationMs, {
        missionRole: role,
        missionWorkerSessionId: completed.workerSessionId,
        missionFeatureId: completed.featureId,
        ...(modelId ? { modelId } : {}),
      });
    } catch (error) {
      logWarn('[MissionRunner] Failed to record worker completion metrics', {
        workerSessionId: completed.workerSessionId,
        featureId: completed.featureId,
        cause: error,
      });
    }
  }
}

export { MissionRunner };
