import { logException, logWarn } from '@factory/logging';

import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isDroidsViewEnabled } from '@/services/droids-view/droidState';
import { gracefulMissionExit } from '@/services/mission/gracefulMissionExit';
import { processTracker } from '@/services/ProcessTracker';
import { getSessionService } from '@/services/SessionService';
import { getTerminalService } from '@/services/TerminalService';
import { ExitStage, ShutdownPhase, ShutdownTrigger } from '@/utils/enums';
import { endProgramResume } from '@/utils/programResume';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import type { TuiExit } from '@/utils/types';

/**
 * A droid on another machine keeps running after this TUI leaves it: the
 * Droids view says so, and a mission participant there is still needed.
 */
function keepsRunningElsewhere(sessionId: string): boolean {
  const adapter = getTuiDaemonAdapter();
  return Boolean(
    (isDroidsViewEnabled() && adapter.isRemoteSession(sessionId)) ||
    adapter.getRemoteDroidMachineId(sessionId)
  );
}

/**
 * Starts the steps a TUI exit owes before teardown, whichever way the user
 * left, unless the process is already committed to exiting. The running
 * turn is interrupted before anything it runs is killed, so it records a
 * cancellation rather than a tool that died under it, and the exit holds
 * for that record into the turn-cancellation stage.
 * SessionEnd hooks and the mission pause are promises made to the user, so
 * both outlast the owner stage: the hooks hold the exit until they finish,
 * the pause until the handoff stage ends.
 */
export function startTuiExit(
  { trigger, triggeredAtMs }: TuiExit,
  { sessionId, turnRunning }: { sessionId: string | null; turnRunning: boolean }
): void {
  const shutdownCoordinator = getShutdownCoordinator();
  const ctrlC = trigger === ShutdownTrigger.CtrlC;
  // Two Ctrl+C presses demand a stop: output that a stalled reader never
  // takes gets the grace period, not an open-ended wait.
  if (ctrlC) shutdownCoordinator.requestTermination();
  // Once the process is committed to exiting, by this function or by another
  // path, a TUI exit adds only the termination demand above. Starting the
  // steps below then would interrupt the turn and kill its tools a second
  // time, or race the shutdown already running.
  if (shutdownCoordinator.exitSignal.aborted) return;
  shutdownCoordinator.markExitTriggered(trigger, triggeredAtMs);
  // The user ended this Droid, so the terminal must not bring it back. Exits
  // the terminal causes never get here: the record is what they need.
  endProgramResume();
  const interrupted =
    sessionId && turnRunning && !keepsRunningElsewhere(sessionId)
      ? getTuiDaemonAdapter()
          .interruptSessionForExit(sessionId)
          .catch((error: unknown) => {
            logWarn('[TuiExit] Could not interrupt the running session', {
              sessionId,
              cause: error,
            });
          })
      : Promise.resolve();
  shutdownCoordinator.holdForTurnCancellation(interrupted);
  getSessionService()
    .executeSessionEndHooks({
      reason: ctrlC ? 'prompt_input_exit' : 'other',
      owner: 'client',
    })
    .catch((error: unknown) => {
      logException(error, '[TuiExit] SessionEnd hooks failed');
    });
  shutdownCoordinator.deferExit(
    shutdownCoordinator.withinExitStage(
      ExitStage.Handoff,
      gracefulMissionExit()
    )
  );

  void shutdownCoordinator
    .runOwnerSteps(
      // What these leave running when the stage ends is handed to the exit
      // courier, after the turn recorded its cancellation.
      interrupted.then(() =>
        Promise.allSettled([
          processTracker.killForExit(),
          backgroundProcessTracker.killAllProcesses(),
          getTerminalService().releaseAll(),
        ])
      )
    )
    .finally(() => shutdownCoordinator.endExitPhase(ShutdownPhase.ExitCleanup));
}
