import { DaemonSpecificNotificationType } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  DroidErrorType,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';

import { ChildSessionNotificationKind } from '@/services/daemon/enums';
import type { ChildSessionNotificationClassification } from '@/services/daemon/types';

import type {
  DaemonSessionNotification,
  DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';

type DaemonNotification = DaemonSessionNotification['params']['notification'];
type SessionNotification = DaemonSessionNotificationParams['notification'];

export function isProcessExitNotification(
  notification: DaemonNotification
): boolean {
  return (
    notification.type === SessionNotificationType.ERROR &&
    notification.errorType === DroidErrorType.PROCESS_EXIT_ERROR
  );
}

/**
 * Whether a child notification proves the child's turn is making progress,
 * for the watchdogs that give up on a stalled child. A heartbeat counts as
 * progress only while the child's turn is inside the call, or is held
 * waiting for it; a detached one proves only that a background command is
 * alive. A heartbeat from an older child without the field counts.
 */
export function isChildProgressNotification(
  notification: SessionNotification
): boolean {
  return !(
    notification.type === SessionNotificationType.TOOL_EXECUTION_HEARTBEAT &&
    notification.detached === true
  );
}

/**
 * Classify lifecycle notifications shared by foreground and background child
 * sessions. A generic ERROR is diagnostic because the child emits the
 * authoritative AGENT_TURN_COMPLETED notification from its turn-finally path.
 * PROCESS_EXIT_ERROR remains terminal because the process cannot emit another
 * event after an unexpected exit.
 */
export function classifyChildSessionNotification(
  notification: SessionNotification
): ChildSessionNotificationClassification {
  if (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED) {
    const processExit =
      notification.reason === AgentTurnCompletionReason.ProcessExit;
    return {
      kind: ChildSessionNotificationKind.Terminal,
      notificationType: notification.type,
      reason: notification.reason,
      processExit,
    };
  }
  if (notification.type === DaemonSpecificNotificationType.SESSION_INACTIVITY) {
    return { kind: ChildSessionNotificationKind.DaemonReap };
  }
  if (notification.type === SessionNotificationType.ERROR) {
    return isProcessExitNotification(notification)
      ? {
          kind: ChildSessionNotificationKind.Terminal,
          notificationType: notification.type,
          reason: undefined,
          processExit: true,
        }
      : { kind: ChildSessionNotificationKind.DiagnosticError };
  }
  return { kind: ChildSessionNotificationKind.NotTerminal };
}
