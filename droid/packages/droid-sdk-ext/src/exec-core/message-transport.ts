import { JsonRpcMessageSchema } from '@factory/droid-sdk-core/protocol/shared';

import { defaultExecCoreDeps } from './default-deps.js';
import { logWarn } from './deps.js';
import { resolveExecCoreDeps } from './observability-adapter.js';

import type { ExecCoreDeps, Logger } from './types.js';
import type {
  DroidClientTransport,
  StringFramedDroidClientTransport,
} from '@factory/droid-sdk-core/protocol/droid';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

class JsonRpcCodecTransport implements DroidClientTransport {
  private readonly transport: StringFramedDroidClientTransport;

  private readonly logger: Logger;

  constructor(transport: StringFramedDroidClientTransport, logger: Logger) {
    this.transport = transport;
    this.logger = logger;
  }

  send(message: JsonRpcMessage): Promise<void> {
    return this.transport.send(JSON.stringify(message));
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.transport.onMessage((frame) => {
      const message = decodeDroidMessage(frame, this.logger);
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
  transport: StringFramedDroidClientTransport,
  deps: ExecCoreDeps = defaultExecCoreDeps
): DroidClientTransport {
  const { logger } = resolveExecCoreDeps(undefined, deps);
  return new JsonRpcCodecTransport(transport, logger);
}

/** Decode external frames without swallowing exceptions from message handlers. */
export function decodeDroidMessage(
  frame: string,
  logger: Logger
): JsonRpcMessage | undefined {
  try {
    return JsonRpcMessageSchema.parse(JSON.parse(frame));
  } catch (error) {
    logWarn(logger, '[DroidClient] Failed to handle message', {
      errorName: error instanceof Error ? error.name : typeof error,
      messageByteLength: new TextEncoder().encode(frame).byteLength,
    });
    return undefined;
  }
}
