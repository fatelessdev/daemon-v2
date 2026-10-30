import { TransportState } from './enums';

import type { ConnectionStatus } from './types';

/**
 * Whether a connection can serve RPCs: socket open AND authenticated.
 *
 * The single definition of usability. Both
 * {@link DaemonSessionController.isFullyConnected} and the frontend's
 * `ConnectionState` mapper derive from it, so the predicate callers gate on and
 * the state a UI renders as "Connected" cannot drift apart when the definition
 * gains an axis (e.g. peer liveness, once a heartbeat exists).
 */
export function isUsableConnectionStatus(status: ConnectionStatus): boolean {
  return (
    status.transport === TransportState.Connected && status.isAuthenticated
  );
}
