import { SessionStateEvent } from '@factory/daemon-sdk/session';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

export function createSessionStoreSubscribe(
  sessionId: string | null,
  events: readonly SessionStateEvent[]
) {
  return (onStoreChange: () => void): (() => void) => {
    if (!sessionId) return () => {};
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();

    return ssm.subscribeToSessionEvents(events, (_event, payload) => {
      if (payload.sessionId === sessionId) {
        onStoreChange();
      }
    });
  };
}
