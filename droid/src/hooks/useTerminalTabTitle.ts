import { DroidEvent } from '@factory/daemon-sdk';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';

import { useMountEffect } from '@/hooks/useMountEffect';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import { setTerminalTabTitle } from '@/utils/terminalTitle';

import type { AggregatedControllerEvents } from '@factory/daemon-sdk';

/**
 * Mirrors title updates of the session on screen into the terminal tab.
 *
 * The daemon (stream-jsonrpc droid) doesn't have access to the terminal, so
 * the renderer reflects title changes in the tab. Listens on every machine's
 * notifications so a remote droid's generated title arrives too, and skips
 * every other session: background droids and mission agents get titles too.
 */
export function useTerminalTabTitle(): void {
  useMountEffect(() => {
    const events = getTuiDaemonAdapter().getControllerEvents();
    const onNotification: AggregatedControllerEvents[DroidEvent.SessionNotification] =
      (_machineId, { sessionId, notification }) => {
        if (
          notification.type === SessionNotificationType.SESSION_TITLE_UPDATED &&
          sessionId === getSessionService().getCurrentSessionId()
        ) {
          setTerminalTabTitle(notification.title);
        }
      };
    events.on(DroidEvent.SessionNotification, onNotification);
    return () => {
      events.off(DroidEvent.SessionNotification, onNotification);
    };
  });
}
