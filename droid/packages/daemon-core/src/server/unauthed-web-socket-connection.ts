import { AuthedWebSocketConnection } from './authed-web-socket-connection';
import { UnauthedDaemonConnection } from './unauthed-daemon-connection';
import { WebSocketServerTransport } from './web-socket-server-transport';

import type {
  CreateAuthedDaemonConnectionParams,
  DaemonWebSocket,
} from './types';

export class UnauthedWebSocketConnection extends UnauthedDaemonConnection {
  private readonly ws: DaemonWebSocket;

  private readonly transport: WebSocketServerTransport;

  public constructor(ws: DaemonWebSocket) {
    const transport = new WebSocketServerTransport(ws);
    super(transport, { isExternalClientConnection: true });
    this.ws = ws;
    this.transport = transport;
  }

  createAuthenticatedConnection(
    params: CreateAuthedDaemonConnectionParams
  ): AuthedWebSocketConnection {
    return new AuthedWebSocketConnection({
      ...params,
      unauthenticatedConnection: this,
    });
  }

  getWebSocket(): DaemonWebSocket {
    return this.ws;
  }

  getTransport(): WebSocketServerTransport {
    return this.transport;
  }
}
