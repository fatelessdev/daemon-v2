import {
  JsonRpcErrorCode,
  JsonRpcBaseResponseGenericSchema,
} from '@factory/droid-sdk-core/protocol/shared';

import { logWarn } from '../deps';
import { TransportMessageSchema } from './schemas';

import type {
  DaemonClientInboundFrame,
  DaemonClientTransportEvents,
} from './types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

const JSON_ARRAY_WARNING_THRESHOLD = 10_000;

function countArrayElements(value: unknown): number {
  let count = 0;
  const stack: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (Array.isArray(current)) {
      count += current.length;
    }
    for (const child of Object.values(current)) {
      stack.push(child);
    }
  }
  return count;
}

/** Validate and normalize JSON-decoded frames at serialized transport boundaries. */
export function decodeDaemonMessage(value: unknown): JsonRpcMessage {
  const aggregateArrayElements = countArrayElements(value);
  if (aggregateArrayElements >= JSON_ARRAY_WARNING_THRESHOLD) {
    logWarn(
      '[Daemon] Daemon client received a large inbound JSON-RPC array payload',
      {
        count: aggregateArrayElements,
        limit: JSON_ARRAY_WARNING_THRESHOLD,
      }
    );
  }
  const parsed = TransportMessageSchema.safeParse(value);
  if (parsed.success) return parsed.data;

  // A malformed error must still settle its pending request, not time out.
  const response = JsonRpcBaseResponseGenericSchema.omit({
    error: true,
  }).safeParse(value);
  if (response.success) {
    return {
      ...response.data,
      result: undefined,
      error: {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message: 'Invalid RPC error response',
      },
    };
  }
  throw parsed.error;
}

type MessageHandler = DaemonClientTransportEvents['message'];

/**
 * Delivers a decoded frame to every `message` handler without copying it for
 * the last one. The caller must hold the only reference to `message`. Each
 * earlier handler gets a copy made before the last handler runs, so every
 * handler owns its object. A handler removed by an earlier one during the
 * dispatch is skipped, as iterating the live set would. Every handler gets
 * the same `frame`, so its size is measured at most once.
 */
export function dispatchOwnedMessage({
  handlers,
  message,
  frame,
  copy = structuredClone,
  deliver = (receive, owned) => receive(owned),
}: {
  handlers: ReadonlySet<MessageHandler>;
  message: JsonRpcMessage;
  /** The wire frame `message` was decoded from; omit for in-process messages. */
  frame?: DaemonClientInboundFrame;
  copy?: (source: JsonRpcMessage) => JsonRpcMessage;
  deliver?: (
    receive: (owned: JsonRpcMessage) => void,
    owned: JsonRpcMessage
  ) => void;
}): void {
  const snapshot = [...handlers];
  const lastIndex = snapshot.length - 1;
  for (const [index, handler] of snapshot.entries()) {
    if (!handlers.has(handler)) continue;
    deliver(
      (owned) => handler(owned, frame),
      index === lastIndex ? message : copy(message)
    );
  }
}

/**
 * UTF-8 size of `text`, counted from its UTF-16 code units so a large frame
 * is not encoded a second time just to be measured. An unpaired surrogate
 * counts as the three bytes of the replacement character it encodes to.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** A decoded text frame whose size is measured only if someone asks. */
export function textInboundFrame(text: string): DaemonClientInboundFrame {
  let bytes: number | undefined;
  return {
    utf8ByteLength: () => {
      bytes ??= utf8ByteLength(text);
      return bytes;
    },
  };
}
