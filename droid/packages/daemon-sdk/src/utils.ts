import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { TransportFrameType as WebSocketFrameType } from '@factory/droid-sdk-core/transport-protocol';

import {
  DEFAULT_WEBSOCKET_CONFIG,
  MACHINE_TYPE_WEBSOCKET_OVERRIDES,
} from './constants';
import { WebSocketConnectionError } from './errors';

import type { WebSocketConnectionConfig, WebSocketFrame } from './types';

export function getWebSocketConfigForMachine(
  type: MachineType
): WebSocketConnectionConfig {
  return {
    ...DEFAULT_WEBSOCKET_CONFIG,
    ...MACHINE_TYPE_WEBSOCKET_OVERRIDES[type],
  };
}

/**
 * Settles on cancellation without changing the operation's ownership.
 * Callers must separately stop owned sockets/timers; shared work keeps running.
 * Late rejection is observed, and the abort listener is detached on every exit.
 * Without a signal the operation is returned as is: there is nothing to race.
 */
export function raceWithAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/** Normalizes native WebSocket data synchronously, preserving binary view bounds. */
export function toWebSocketFrame(data: unknown): WebSocketFrame {
  if (typeof data === 'string') {
    return { type: WebSocketFrameType.Text, data };
  }
  if (data instanceof ArrayBuffer) {
    return { type: WebSocketFrameType.Binary, data: new Uint8Array(data) };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      type: WebSocketFrameType.Binary,
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  }
  throw new WebSocketConnectionError('Received unsupported WebSocket message');
}
