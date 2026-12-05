import { JsonRpcMessageSchema } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';

import type {
  DroidClientTransport,
  StringFramedDroidClientTransport,
} from '@factory/droid-sdk-core/protocol/droid';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

/** Decode external frames without swallowing exceptions from message handlers. */
export function decodeDroidMessage(frame: string): JsonRpcMessage | undefined {
  try {
    return JsonRpcMessageSchema.parse(JSON.parse(frame));
  } catch (error) {
    const metadata = {
      errorName: error instanceof Error ? error.name : typeof error,
      messageByteLength: new TextEncoder().encode(frame).byteLength,
    };
    logWarn('[DroidClient] Failed to handle message', metadata);
    return undefined;
  }
}

class JsonRpcCodecTransport implements DroidClientTransport {
  private readonly transport: StringFramedDroidClientTransport;

  constructor(transport: StringFramedDroidClientTransport) {
    this.transport = transport;
  }

  send(message: JsonRpcMessage): Promise<void> {
    return this.transport.send(JSON.stringify(message));
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.transport.onMessage((frame) => {
      const message = decodeDroidMessage(frame);
      if (message) handler(message);
    });
  }

  onError(handler: (error: Error) => void): void {
    this.transport.onError(handler);
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  get isConnected(): boolean {
    return this.transport.isConnected;
  }
}

/**
 * Adapt a serialized boundary to the typed client contract. Typed transports
 * are passed directly to DroidClient and do not use this adapter.
 */
export function withJsonRpcCodec(
  transport: StringFramedDroidClientTransport
): DroidClientTransport {
  return new JsonRpcCodecTransport(transport);
}
