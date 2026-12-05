import { context } from '@opentelemetry/api';

import {
  FACTORY_PROTOCOL_VERSION,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  JsonRpcErrorCode,
  JsonRpcMessageType,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { OtelTracing } from '@factory/logging/tracing';
import { inspectJsonRpcEnvelope } from '@factory/utils/protocol';

import {
  ChannelServerTransport,
  getJsonRpcTelemetryMethod,
} from '../server/channel-server-transport';
import { CLIENT_FRAME_TARGET_BYTES } from '../server/constants/constants';
import { serializeDaemonMessage } from '../server/envelope-helpers';
import { MAX_CLIENT_FRAME_BYTES } from './constants';
import {
  extractMessageTraceMeta,
  injectMessageTraceMeta,
} from './trace-context';

import type { ServerChannel } from '../transport-protocol/ServerChannel';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';
import type { Context } from '@opentelemetry/api';

/**
 * Last-resort guard for every daemon->client JSON-RPC frame. Returns the
 * frame unchanged when it fits, a substituted JSON-RPC error response when an
 * oversized frame is a response to a pending client request (so the caller
 * fails fast instead of timing out), or null when the frame must be dropped.
 */
function guardOversizedClientFrame(
  data: string,
  clientId: string
): string | null {
  const byteLength = Buffer.byteLength(data, 'utf8');
  if (byteLength <= CLIENT_FRAME_TARGET_BYTES) {
    return data;
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(data);
  } catch (error) {
    // Unparseable frames fall through to the drop path below.
    logWarn('[Relay] Failed to parse oversized frame during guard', {
      clientId,
      cause: error,
    });
  }
  const { envelope } = inspectJsonRpcEnvelope(parsed);

  if (byteLength <= MAX_CLIENT_FRAME_BYTES) {
    logWarn('[Relay] Client frame exceeded advertised target', {
      clientId,
      type: envelope?.type,
      method: envelope?.method,
      size: byteLength,
      limit: CLIENT_FRAME_TARGET_BYTES,
    });
    return data;
  }

  if (
    envelope?.type === JsonRpcMessageType.Response &&
    envelope.id !== null &&
    envelope.id !== undefined
  ) {
    logWarn('[Relay] Oversized response replaced with JSON-RPC error', {
      clientId,
      requestId: envelope.id,
      size: byteLength,
      limit: MAX_CLIENT_FRAME_BYTES,
    });
    return JSON.stringify({
      type: JsonRpcMessageType.Response,
      id: envelope.id,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      error: {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: `Response payload (${byteLength} bytes) exceeds the relay frame limit (${MAX_CLIENT_FRAME_BYTES} bytes)`,
        // The reason daemon refusals give an oversized payload, so a client
        // that reads data.reason handles this one the same way.
        data: {
          byteLength,
          maxBytes: MAX_CLIENT_FRAME_BYTES,
          reason: 'too_large',
        },
      },
    });
  }

  logWarn('[Relay] Dropping oversized daemon->client frame', {
    clientId,
    type: envelope?.type,
    method: envelope?.method,
    size: byteLength,
    limit: MAX_CLIENT_FRAME_BYTES,
  });
  return null;
}

/** Adapts byte payloads to RPC strings; guards and tracing never inspect ciphertext. */
export class RelayServerTransport extends ChannelServerTransport {
  private readonly clientId: string;

  constructor(channel: ServerChannel, clientId: string) {
    super(channel, false);
    this.clientId = clientId;
  }

  send(message: JsonRpcMessage, requestMethod?: string): void {
    if (!this.isOpen()) return;
    const guarded = guardOversizedClientFrame(
      serializeDaemonMessage(message, requestMethod),
      this.clientId
    );
    if (guarded === null) return;
    const parentContext = OtelTracing.extractContext(
      extractMessageTraceMeta(guarded)
    );
    context.with(parentContext ?? OtelTracing.getCurrentContext(), () => {
      this.sendSerialized(
        guarded,
        getJsonRpcTelemetryMethod(message, requestMethod)
      );
    });
  }

  /** Called only after the owner rechecks channel liveness following receiveFrame. */
  receive(payload: Uint8Array, spanContext: Context): string {
    return injectMessageTraceMeta(
      Buffer.from(payload).toString('utf8'),
      spanContext
    );
  }
}
