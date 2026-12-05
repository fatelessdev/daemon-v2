import { z } from 'zod';

import {
  DaemonDroidEvent,
  type DaemonBroadcastMessage,
} from '@factory/droid-sdk-core/protocol/daemon';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';

import { withoutPendingMcpSignIn } from '../server/auth/shared-session';

const IPC_OWNER_NOTIFICATION_DENYLIST = new Set<string>([
  SessionNotificationType.MCP_STATUS_CHANGED,
  SessionNotificationType.MCP_AUTH_REQUIRED,
  SessionNotificationType.MCP_AUTH_COMPLETED,
  SessionNotificationType.ASSISTANT_TEXT_DELTA,
  SessionNotificationType.ASSISTANT_TEXT_COMPLETE,
  SessionNotificationType.THINKING_TEXT_DELTA,
  SessionNotificationType.THINKING_TEXT_COMPLETE,
  SessionNotificationType.TOOL_CALL,
  SessionNotificationType.TOOL_RESULT,
  SessionNotificationType.TOOL_PROGRESS_UPDATE,
  SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED,
  SessionNotificationType.SCRIPT_ORACLE_CHANGED,
  SessionNotificationType.STRUCTURED_OUTPUT,
]);

const NotificationTypeSchema = z.object({
  params: z.object({
    notification: z.object({ type: z.string() }),
  }),
});

function shouldForwardNotificationToFilteredListener(notification: {
  type: string;
}): boolean {
  return !IPC_OWNER_NOTIFICATION_DENYLIST.has(notification.type);
}

/**
 * The message as a member of a shared session receives it, or undefined when
 * the member is not sent it. Only the owner can use a workstream's local
 * shared folder, so no member is told where it is. A viewer cannot sign in to
 * an MCP server, so it hears each server's status without the sign-in the
 * server waits on, and is not asked to sign in.
 */
export function forSharedSessionMember(
  message: DaemonBroadcastMessage,
  member: { isViewer: boolean }
): DaemonBroadcastMessage | undefined {
  if (message.method !== DaemonDroidEvent.SESSION_NOTIFICATION) return message;
  const { notification } = message.params;
  if (
    notification.type === SessionNotificationType.SETTINGS_UPDATED &&
    notification.settings.sharedFolderPath !== undefined
  ) {
    const { sharedFolderPath: _, ...settings } = notification.settings;
    return {
      ...message,
      params: {
        ...message.params,
        notification: { ...notification, settings },
      },
    };
  }
  if (!member.isViewer) return message;
  if (notification.type === SessionNotificationType.MCP_AUTH_REQUIRED) {
    return undefined;
  }
  if (notification.type === SessionNotificationType.MCP_STATUS_CHANGED) {
    return {
      ...message,
      params: {
        ...message.params,
        notification: {
          ...notification,
          servers: notification.servers.map(withoutPendingMcpSignIn),
        },
      },
    };
  }
  return message;
}

export function shouldForwardToFilteredListener(message: unknown): boolean {
  const parsed = NotificationTypeSchema.safeParse(message);
  return (
    !parsed.success ||
    shouldForwardNotificationToFilteredListener(parsed.data.params.notification)
  );
}
