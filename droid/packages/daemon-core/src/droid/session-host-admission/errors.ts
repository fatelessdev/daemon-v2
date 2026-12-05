import {
  DAEMON_SESSION_IN_USE_REASON,
  type DaemonSessionInUseRefusal,
  type SessionHolder,
} from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';

/** Refuses a session another process on this machine hosts. */
export class SessionInUseError extends MetaError {
  readonly sessionId: string;

  readonly holder: SessionHolder;

  constructor(sessionId: string, holder: SessionHolder) {
    super('Session is hosted by another process', {
      reason: DAEMON_SESSION_IN_USE_REASON,
      sessionId,
      owner: holder.kind,
      pid: holder.pid,
    });
    Object.setPrototypeOf(this, SessionInUseError.prototype);
    this.name = 'SessionInUseError';
    this.sessionId = sessionId;
    this.holder = holder;
  }

  /** `data` of the JSON-RPC `CONFLICT` error that answers the refused request. */
  get refusal(): DaemonSessionInUseRefusal {
    return {
      reason: DAEMON_SESSION_IN_USE_REASON,
      sessionId: this.sessionId,
      holder: this.holder,
    };
  }
}
