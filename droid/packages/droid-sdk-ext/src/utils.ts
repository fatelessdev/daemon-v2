import { ProtocolError } from './exec-core/errors.js';
import { SDK_TAG } from './constants.js';
import {
  SessionSettingsSchema,
  type SessionSettings,
} from './schemas/sdk-local.js';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mergeSessionSettings(
  current: SessionSettings,
  patch: Record<string, unknown>
): SessionSettings {
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return SessionSettingsSchema.parse(merged);
}

export function withSdkTag(tags: SessionTag[] = []): SessionTag[] {
  return [...tags.filter((tag) => tag.name !== SDK_TAG.name), SDK_TAG];
}

type ResponseResult<Response> = Response extends { result: infer Result }
  ? Result
  : never;

export function unwrapResponseResult<
  Response extends {
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  },
>(response: Response): ResponseResult<Response> {
  if (response.error) {
    throw new ProtocolError(response.error.message, {
      code: response.error.code,
      data: response.error.data,
    });
  }
  if (response.result === undefined) {
    throw new ProtocolError('Response did not include a result');
  }
  return response.result as ResponseResult<Response>;
}
