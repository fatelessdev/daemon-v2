import type { z } from 'zod';

// A registered symbol, so the role survives duplicate copies of this module
// (CJS and ESM builds) in one process.
const WIRE_ROLE = Symbol.for('@factory/droid-sdk-core/wire-role');

/**
 * Declares how peers on other versions use a schema whose name does not say
 * it. A `read` schema parses what a newer writer may send and a `write`
 * schema validates what a writer submits (docs/api-compatibility.md). By convention
 * `*ResponseSchema`, `*ResultSchema` and `*NotificationSchema` are read and
 * `*RequestSchema`, `*ParamsSchema` and `*QuerySchema` are write. The
 * wire-schema check in apps/scripts reads the marker; parsing is unchanged.
 */
export function wireRole<T extends z.ZodTypeAny>(
  schema: T,
  role: 'read' | 'write'
): T {
  Object.defineProperty(schema, WIRE_ROLE, { value: role, configurable: true });
  return schema;
}

export function getWireRole(schema: unknown): 'read' | 'write' | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const role: unknown = Reflect.get(schema, WIRE_ROLE);
  return role === 'read' || role === 'write' ? role : undefined;
}
