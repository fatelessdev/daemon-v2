import { logException, logWarn } from '@factory/logging';

import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isDroidsViewEnabled } from '@/services/droids-view/droidState';
import { gracefulMissionExit } from '@/services/mission/gracefulMissionExit';
import { processTracker } from '@/services/ProcessTracker';
import { getSessionService } from '@/services/SessionService';
import { getTerminalService } from '@/services/TerminalService';
import { ExitStage, ShutdownPhase, ShutdownTrigger } from '@/utils/enums';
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
 * Starts the steps every TUI exit owes before teardown, whichever way the
 * user left. The running turn is interrupted before anything it runs is
 * killed, so it records a cancellation rather than a tool that died under
 * it, and the exit holds for that record into the turn-cancellation stage.
 * SessionEnd hooks and the mission pause are promises made to the user, so
 * both outlast the owner stage: the hooks hold the exit until they finish,
 * the pause until the handoff stage ends.
 */
export function startTuiExit(
  { trigger, triggeredAtMs }: TuiExit,
  { sessionId, turnRunning }: { sessionId: string | null; turnRunning: boolean }
): void {
  const shutdownCoordinator = getShutdownCoordinator();
  shutdownCoordinator.markExitTriggered(trigger, triggeredAtMs);
  const ctrlC = trigger === ShutdownTrigger.CtrlC;
  // Two Ctrl+C presses demand a stop: output that a stalled reader never
  // takes gets the grace period, not an open-ended wait.
  if (ctrlC) shutdownCoordinator.requestTermination();

  const interrupted =
    sessionId && turnRunning && !keepsRunningElsewhere(sessionId)
      ? getTuiDaemonAdapter()
          .interruptSession(sessionId)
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
          processTracker.killAllProcesses(),
          backgroundProcessTracker.killAllProcesses(),
          getTerminalService().releaseAll(),
        ])
      )
    )
    .finally(() => shutdownCoordinator.endExitPhase(ShutdownPhase.ExitCleanup));
}
