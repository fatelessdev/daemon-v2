import { DroidEvent } from '@factory/daemon-sdk';
import {
  DroidWorkingState,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';

import { WORKING_STATE_EVENTS } from '@/hooks/constants';
import { useMountEffect } from '@/hooks/useMountEffect';
import { createSessionStoreSubscribe } from '@/hooks/utils/sessionStoreSubscribe';
import {
  getPendingAskUserRequestForSession,
  subscribeToAskUserChanges,
} from '@/services/AskUserAnswerStore';
import { isProcessExitNotification } from '@/services/daemon/processExitNotifications';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { ProgramStatusState } from '@/utils/enums';
import {
  deriveProgramStatus,
  programStatusStateForTurnCompletion,
  reportProgramStatus,
} from '@/utils/programStatus';

/** Mount in a component keyed by sessionId. The daemon has no terminal. */
export function useProgramStatusReporting(sessionId: string | null): void {
  useMountEffect(() => {
    const adapter = getTuiDaemonAdapter();
    const readWorkingState = (): DroidWorkingState =>
      sessionId
        ? (adapter
            .getSessionStateManager()
            .getSessionManager(sessionId)
            ?.getDroidWorkingState() ?? DroidWorkingState.Idle)
        : DroidWorkingState.Idle;
    let workingState = readWorkingState();
    let lastTurnState = ProgramStatusState.Idle;
    let turnCompleted = false;
    let processExited = false;
    const permissions = new Set<string>();
    const report = (): void => {
      reportProgramStatus(
        processExited
          ? { state: lastTurnState }
          : deriveProgramStatus({
              workingState,
              permissionPending: permissions.size > 0,
              questionPending: Boolean(
                sessionId && getPendingAskUserRequestForSession(sessionId)
              ),
              lastTurnState,
            })
      );
    };
    const unsubscribeState = createSessionStoreSubscribe(
      sessionId,
      WORKING_STATE_EVENTS
    )(() => {
      const nextState = readWorkingState();
      // Read every transition, including turns React batches into one render.
      if (
        workingState === DroidWorkingState.Idle &&
        nextState !== DroidWorkingState.Idle
      ) {
        lastTurnState = ProgramStatusState.Idle;
        turnCompleted = false;
        processExited = false;
      }
      workingState = nextState;
      report();
    });
    const unsubscribe = sessionId
      ? adapter.subscribeToSessionNotifications(sessionId, (notification) => {
          if (isProcessExitNotification(notification)) {
            // A worker can self-exit after an authoritative completion.
            if (!turnCompleted) lastTurnState = ProgramStatusState.Error;
            processExited = true;
            report();
            return;
          }
          if (
            notification.type !== SessionNotificationType.AGENT_TURN_COMPLETED
          )
            return;
          turnCompleted = true;
          lastTurnState = programStatusStateForTurnCompletion(
            notification.reason
          );
          report();
        })
      : undefined;
    const controllerEvents = adapter.getControllerEvents();
    const onPermissionResolved = (
      _machineId: string,
      requestId: string
    ): void => {
      if (permissions.delete(requestId)) report();
    };
    controllerEvents.on(DroidEvent.PermissionResolved, onPermissionResolved);
    const unsubscribePermissions = sessionId
      ? adapter.subscribeToPermissionRequests(sessionId, (permission) => {
          permissions.add(permission.requestId);
          report();
        })
      : undefined;
    const unsubscribeQuestions = subscribeToAskUserChanges(report);
    report();
    return () => {
      unsubscribe?.();
      unsubscribePermissions?.();
      controllerEvents.off(DroidEvent.PermissionResolved, onPermissionResolved);
      unsubscribeState();
      unsubscribeQuestions();
    };
  });
}
