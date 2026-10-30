/** Whether `value` is a plain key-value record: an object that is neither `null` nor an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && !!value && !Array.isArray(value);
}

/**
 * Reads one dotted field path (`scheduler.state`) off a document, as
 * Firestore field paths address it: `undefined` where the path is missing
 * or passes through a value that is not a record, arrays included.
 */
export function readFieldPath(document: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (cursor, segment) => (isRecord(cursor) ? cursor[segment] : undefined),
      document
    );
}
