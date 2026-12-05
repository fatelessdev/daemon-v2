import { isRecord } from '@factory/utils/json';

export function stringField(
  object: Record<string, unknown>,
  key: string
): string | undefined {
  const value = object[key];
  return typeof value === 'string' ? value : undefined;
}

export function numberField(
  object: Record<string, unknown>,
  key: string
): number | undefined {
  const value = object[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function objectField(
  object: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const value = object[key];
  return isRecord(value) ? value : undefined;
}

export function arrayField(
  object: Record<string, unknown>,
  key: string
): unknown[] {
  const value = object[key];
  return Array.isArray(value) ? value : [];
}

/** A time the source wrote as an ISO string. */
export function parseTimeMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}
