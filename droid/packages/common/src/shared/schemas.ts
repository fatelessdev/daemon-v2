import { z } from 'zod';

import { AppErrorAction } from './enums.ts';

/**
 * Error Desktop main sends on `APP_ERROR_CHANNEL`. The preload validates it
 * before buffering it for the renderer's toast listener.
 */
export const AppErrorPayloadSchema = z.object({
  error: z.string(),
  action: z.nativeEnum(AppErrorAction).optional(),
});

/**
 * Canonical HTTP deployment origin with an optional path prefix.
 * Trailing slashes are stripped so route paths can be appended without
 * producing double slashes.
 */
export const HttpBaseHostSchema = z
  .string()
  .trim()
  .transform((value, context) => {
    if (!URL.canParse(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a valid URL',
      });
      return z.NEVER;
    }

    const url = new URL(value);
    const isValid =
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !value.includes('?') &&
      !value.includes('#');
    if (!isValid) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Must be an HTTP(S) host without credentials, a query, or a fragment',
      });
      return z.NEVER;
    }

    return value.replace(/\/+$/, '');
  });
