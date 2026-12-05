import {
  COMPRESSED_PAYLOAD_TAG,
  isLoopbackHost,
} from '@factory/droid-sdk-core/protocol/daemon';
import { encodeDaemonPayload } from '@factory/droid-sdk-core/transport-protocol';

import { serializeDaemonMessage } from './envelope-helpers';

import type { DaemonWebSocket, ServerTransport } from './types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

export class WebSocketServerTransport implements ServerTransport {
  private readonly ws: DaemonWebSocket;

  private compressPayloads = false;

  public constructor(ws: DaemonWebSocket) {
    this.ws = ws;
  }

  get peerOnThisMachine(): boolean {
    return isLoopbackHost(this.ws.remoteAddress);
  }

  send(message: JsonRpcMessage, requestMethod?: string): void {
    const serialized = serializeDaemonMessage(message, requestMethod);
    if (!this.compressPayloads) {
      this.ws.send(serialized);
      return;
    }
    const payload = encodeDaemonPayload(Buffer.from(serialized, 'utf8'));
    this.ws.send(
      payload[0] === COMPRESSED_PAYLOAD_TAG
        ? Uint8Array.from(payload).buffer
        : serialized
    );
  }

  enablePayloadCompression(): void {
    this.compressPayloads = true;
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
