import { AuthedDaemonConnection } from '../authed-daemon-connection';

import type { AuthedDaemonConnectionParams } from '../types';
import type { UnauthedIpcConnection } from './unauthed-ipc-connection';

type AuthedIpcConnectionParams = AuthedDaemonConnectionParams & {
  unauthenticatedConnection: UnauthedIpcConnection;
};

export class AuthedIpcConnection extends AuthedDaemonConnection {
  public constructor(params: AuthedIpcConnectionParams) {
    const { unauthenticatedConnection, ...connectionParams } = params;
    super({
      ...connectionParams,
      // Reuse the unauthed connection's transport so isOpen/close reflect a
      // single processRef.
      transport: unauthenticatedConnection.getTransport(),
    });
  }

  isOpen(): boolean {
    return super.isOpen();
  }

  close(): void {
    super.close();
  }
}
