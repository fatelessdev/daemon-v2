const UNPAIRED_SURROGATE_REGEX =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

let graphemeSegmenter: Intl.Segmenter | undefined;

/**
 * Longest prefix within a UTF-16 code-unit budget (like String#length),
 * without splitting a grapheme: surrogate pairs, joined emojis, and combining
 * marks stay together. No suffix is added; callers reserve its budget.
 */
export function truncateString(value: string, maxLength: number): string {
  const limit = Math.max(0, Math.floor(maxLength));
  if (!limit) {
    return '';
  }
  if (value.length <= limit) {
    return value;
  }

  // Firefox before 125 has no Intl.Segmenter; there, only keep surrogate pairs
  // whole.
  if (!graphemeSegmenter && typeof Intl.Segmenter !== 'function') {
    const lastCodeUnit = value.charCodeAt(limit - 1);
    const splitsSurrogatePair =
      lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff;
    return value.slice(0, splitsSurrogatePair ? limit - 1 : limit);
  }
  graphemeSegmenter ??= new Intl.Segmenter(undefined, {
    granularity: 'grapheme',
  });
  // The boundary at or before the limit depends on nothing past the code
  // point that starts there, so the rest of a long input is not segmented.
  const end =
    graphemeSegmenter.segment(value.slice(0, limit + 2)).containing(limit)
      ?.index ?? limit;
  return value.slice(0, end);
}

/** The length of `text` in UTF-8 bytes, where there is no `Buffer` (the renderers). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Whether `text` is more than `limitBytes` long in UTF-8. A UTF-16 code unit
 * is at least one and at most three UTF-8 bytes, so only a text whose length
 * falls between the two bounds is encoded to find out.
 */
export function exceedsUtf8Bytes(text: string, limitBytes: number): boolean {
  if (text.length > limitBytes) return true;
  if (text.length * 3 <= limitBytes) return false;
  return utf8ByteLength(text) > limitBytes;
}

// Slicing by UTF-16 code units can leave an unpaired surrogate, which cannot be
// encoded as valid UTF-8. Firestore (and JSON.stringify -> UTF-8) reject those.
export function sanitizeStringToWellFormed(value: string): string {
  const maybeToWellFormed = Reflect.get(String.prototype, 'toWellFormed');

  if (typeof maybeToWellFormed === 'function') {
    return String(maybeToWellFormed.call(value));
  }

  return value.replace(UNPAIRED_SURROGATE_REGEX, '\uFFFD');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeDeepToWellFormedUnknown(value: unknown): unknown {
  if (typeof value === 'string') {
    return sanitizeStringToWellFormed(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeepToWellFormedUnknown(item));
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sanitizeDeepToWellFormedUnknown(item),
      ])
    );
  }

  return value;
}

export function sanitizeDeepToWellFormed<T>(value: T): T {
  return sanitizeDeepToWellFormedUnknown(value) as T;
}
