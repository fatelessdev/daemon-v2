import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type {
  SessionStateEventName,
  SessionStateEventPayload,
} from '../state/types';

type ShouldNotifySessionEvent = (
  event: SessionStateEventName,
  payload: SessionStateEventPayload<SessionStateEventName>
) => boolean;

export function createSessionStoreSubscribe(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null,
  events: readonly SessionStateEventName[],
  shouldNotify: ShouldNotifySessionEvent = () => true
) {
  return (onStoreChange: () => void): (() => void) => {
    if (!ssm || !sessionId) return () => {};

    return ssm.subscribeToSessionEvents(events, (event, payload) => {
      if (payload.sessionId !== sessionId) {
        return;
      }
      if (shouldNotify(event, payload)) {
        onStoreChange();
      }
    });
  };
}
