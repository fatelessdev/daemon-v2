import {
  INBOUND_JSON_ARRAY_ELEMENT_LIMIT,
  INBOUND_JSON_ARRAY_ELEMENT_WARNING,
} from './constants';
import { isRecord } from './records';

import type { JsonValue, LargeInboundJsonArrays, RawJson } from './types';

function storableString(value: string): string {
  return value.toWellFormed().replaceAll('\u0000', '\uFFFD');
}

/** Whether PostgreSQL text/JSONB keeps this string unchanged. */
export function isStorableText(value: string): boolean {
  return storableString(value) === value;
}

/**
 * `value` without the characters PostgreSQL text cannot store: NUL and
 * unpaired surrogates, dropped rather than replaced. For text a request
 * already accepted, such as a message excerpt, so the row is written rather
 * than refused by the database.
 */
export function stripNonPostgresText(value: string): string {
  return isStorableText(value)
    ? value
    : Array.from(value).filter(isStorableText).join('');
}

/**
 * The JSON representation PostgreSQL JSONB can store. Replace NULs and lone
 * surrogates with U+FFFD, including in keys. Use the same normalization when
 * comparing a source value with a persisted copy.
 */
export function toStorableJsonb<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_key, nested: unknown) => {
    if (typeof nested === 'string') return storableString(nested);
    if (!isRecord(nested)) return nested;
    return Object.fromEntries(
      Object.entries(nested).map(([key, field]) => [storableString(key), field])
    );
  });
}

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

/**
 * The value `text` holds as JSON, or undefined for text that is not JSON,
 * such as a file someone wrote by hand and left malformed.
 */
export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Whether `value` is a raw JSON value (`JSON.rawJSON`), which JSON.stringify
 * writes as the text it holds. A runtime without the API (Safari before
 * 18.4, Firefox) can hold no such value, so there the answer is false.
 */
export function isRawJson(value: unknown): value is RawJson {
  return JSON.isRawJSON?.(value) ?? false;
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
export type { JsonValue, LargeInboundJsonArrays, RawJson } from './types';

declare global {
  /**
   * The TC39 "JSON.parse source text access" API (stage 3): `rawJSON` and
   * `isRawJSON`. V8 and JavaScriptCore since Safari 18.4 ship it;
   * TypeScript's lib does not declare it yet, and this module is shared with
   * browsers that lack it, so both are optional: `isRawJson` answers for
   * every runtime, and a caller that creates raw JSON states its reliance
   * on the API where it does. A file sees these only when this module is in
   * its program, which an import from `@factory/utils/json` ensures.
   */
  interface JSON {
    rawJSON?(text: string): RawJson;
    isRawJSON?(value: unknown): value is RawJson;
  }
}
