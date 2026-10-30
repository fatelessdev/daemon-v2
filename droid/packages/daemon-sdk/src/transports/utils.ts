import {
  JsonRpcErrorCode,
  JsonRpcBaseResponseGenericSchema,
} from '@factory/droid-sdk-core/protocol/shared';

import { TransportMessageSchema } from './schemas';
import { logWarn } from '../deps';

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
