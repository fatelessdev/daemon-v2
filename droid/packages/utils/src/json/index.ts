import {
  INBOUND_JSON_ARRAY_ELEMENT_LIMIT,
  INBOUND_JSON_ARRAY_ELEMENT_WARNING,
} from './constants';

import type { JsonValue, LargeInboundJsonArrays } from './types';

/**
 * Counts elements across all nested arrays in a value.
 * The traversal is iterative and cycle-safe so callers can also use it before
 * inspecting values that did not come directly from JSON.parse.
 */
export function countJsonArrayElements(value: unknown): number {
  const pending = [value];
  const seen = new WeakSet<object>();
  let elements = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      elements += current.length;
    }

    for (const nested of Object.values(current)) {
      pending.push(nested);
    }
  }

  return elements;
}

/**
 * Applies the shared inbound array-size policy to a decoded value. Returns
 * undefined below the warning threshold; hosts own the error and log shapes.
 */
export function findLargeInboundJsonArrays(
  value: unknown
): LargeInboundJsonArrays | undefined {
  const count = countJsonArrayElements(value);
  if (count > INBOUND_JSON_ARRAY_ELEMENT_LIMIT) {
    return { count, limit: INBOUND_JSON_ARRAY_ELEMENT_LIMIT, rejected: true };
  }
  if (count >= INBOUND_JSON_ARRAY_ELEMENT_WARNING) {
    return {
      count,
      limit: INBOUND_JSON_ARRAY_ELEMENT_WARNING,
      rejected: false,
    };
  }
  return undefined;
}

/**
 * Parses a string as a recursively typed JSON value.
 *
 * Use at JSON.parse boundaries whose fields must be inspected before a
 * domain-specific schema can validate the complete object.
 */
export function parseJsonValue(value: string): JsonValue {
  // JSON.parse output is structurally guaranteed to be a JsonValue, so the
  // assertion only replaces `any` without a runtime traversal.
  return JSON.parse(value) as JsonValue;
}

/** Return a recursively key-sorted copy suitable for deterministic JSON encoding. */
function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, nested]) => [key, canonicalizeJson(nested)])
    );
  }
  return value;
}

/** Serialize JSON-compatible data with deterministic code-unit key ordering. */
export function canonicalJsonStringify<T>(
  value: T
): T extends object ? string : string | undefined {
  return JSON.stringify(canonicalizeJson(value)) as T extends object
    ? string
    : string | undefined;
}

export {
  INBOUND_JSON_ARRAY_ELEMENT_LIMIT,
  INBOUND_JSON_ARRAY_ELEMENT_WARNING,
} from './constants';
export { isRecord, readFieldPath } from './records';
export type { JsonValue, LargeInboundJsonArrays } from './types';
