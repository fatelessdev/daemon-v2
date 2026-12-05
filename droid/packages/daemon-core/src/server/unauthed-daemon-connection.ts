import { buildAuthGateResponse } from './auth-gate-response';
import { AuthedDaemonConnection } from './authed-daemon-connection';

import type {
  AuthGateConnection,
  AuthGateResponse,
  CreateAuthedDaemonConnectionParams,
  ServerTransport,
} from './types';

/**
 * Pre-authentication connection wrapping a {@link ServerTransport}. On
 * authenticate it mints an {@link AuthedDaemonConnection} carrying the same
 * transport, so both halves share one I/O channel.
 */
export class UnauthedDaemonConnection implements AuthGateConnection {
  private readonly serverTransport: ServerTransport;

  public readonly isExternalClientConnection: boolean;

  public constructor(
    transport: ServerTransport,
    options: { isExternalClientConnection?: boolean } = {}
  ) {
    this.serverTransport = transport;
    this.isExternalClientConnection =
      options.isExternalClientConnection === true;
  }

  isOpen(): boolean {
    return this.serverTransport.isOpen();
  }

  close(): void {
    this.serverTransport.close();
  }

  sendAuthGateResponse(response: AuthGateResponse): void {
    this.serverTransport.send(buildAuthGateResponse(response));
  }

  createAuthenticatedConnection(
    params: CreateAuthedDaemonConnectionParams
  ): AuthedDaemonConnection {
    return new AuthedDaemonConnection({
      ...params,
      transport: this.serverTransport,
    });
  }
}
