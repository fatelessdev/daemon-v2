import { useLayoutEffect, useRef } from 'react';

import { DroidEvent } from '@factory/daemon-sdk';
import {
  DROID_RUNNING_STATES,
  DroidWorkingState,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';

import type { WorkstreamRunState } from '@/components/workstream-control/enums';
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
export function useProgramStatusReporting(
  sessionId: string | null,
  workstream?: WorkstreamRunState
): void {
  // The roster can change between turns. Re-report without restarting the
  // subscriptions, which would forget outstanding permissions and the last turn.
  const updateWorkstream = useRef<
    ((state?: WorkstreamRunState) => void) | undefined
  >(undefined);
  useLayoutEffect(() => {
    updateWorkstream.current?.(workstream);
  }, [workstream]);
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
    let runState = workstream;
    const report = (): void => {
      reportProgramStatus(
        deriveProgramStatus({
          workingState: processExited ? DroidWorkingState.Idle : workingState,
          permissionPending: !processExited && permissions.size > 0,
          questionPending: Boolean(
            !processExited &&
            sessionId &&
            getPendingAskUserRequestForSession(sessionId)
          ),
          lastTurnState,
          workstream: runState,
        })
      );
    };
    updateWorkstream.current = (next) => {
      runState = next;
      report();
    };
    const unsubscribeState = createSessionStoreSubscribe(
      sessionId,
      WORKING_STATE_EVENTS
    )(() => {
      const nextState = readWorkingState();
      // Read every transition, including turns React batches into one render.
      // A turn starts when work begins from Idle or from a resting prompt.
      if (
        !DROID_RUNNING_STATES.has(workingState) &&
        DROID_RUNNING_STATES.has(nextState)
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
      updateWorkstream.current = undefined;
      unsubscribe?.();
      unsubscribePermissions?.();
      controllerEvents.off(DroidEvent.PermissionResolved, onPermissionResolved);
      unsubscribeState();
      unsubscribeQuestions();
    };
  });
}
