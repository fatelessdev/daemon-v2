import { serializeDaemonMessage } from './envelope-helpers';

import type { DaemonWebSocket, ServerTransport } from './types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

export class WebSocketServerTransport implements ServerTransport {
  private readonly ws: DaemonWebSocket;

  public constructor(ws: DaemonWebSocket) {
    this.ws = ws;
  }

  send(message: JsonRpcMessage, requestMethod?: string): void {
    this.ws.send(serializeDaemonMessage(message, requestMethod));
  }

  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.ws.close();
  }

  getWebSocket(): DaemonWebSocket {
    return this.ws;
  }
}
