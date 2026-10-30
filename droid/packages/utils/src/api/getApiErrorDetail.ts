import { z } from 'zod';

import { HttpStatusCode } from '@factory/logging/errors';

import { ApiError } from './errors';

const publicApiErrorDataSchema = z
  .object({
    code: z.string().trim().min(1).optional().catch(undefined),
    detail: z.string().trim().min(1).optional().catch(undefined),
    metadata: z
      .object({
        errorType: z.string().trim().min(1).optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
  })
  .strip();

function getApiErrorData(
  error: unknown
): z.infer<typeof publicApiErrorDataSchema> | null {
  if (!(error instanceof ApiError)) return null;
  const result = publicApiErrorDataSchema.safeParse(error.response?.data);
  return result.success ? result.data : null;
}

/**
 * Extract the human-readable `detail` field from an ApiError's response body
 * (RFC 7807 / ResponseError shape), trimming surrounding whitespace. Returns
 * null if the error is not an ApiError or the body has no non-empty string
 * `detail`. Use this to surface the server's user-facing message in the UI
 * without having to parse the
 * `HTTP <status>:` prefix that `useApi` prepends to `error.message`.
 */
export function getApiErrorDetail(error: unknown): string | null {
  const data = getApiErrorData(error);
  return data?.detail ?? null;
}

/**
 * Whether the server refused the request with HTTP 429. A rate-limited request
 * was rejected before it was processed, so the caller can wait and replay it.
 */
export function isApiRateLimitError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.statusCode === HttpStatusCode.RateLimitExceeded
  );
}

/** Extract the machine-readable top-level `code` from an API error body. */
export function getApiErrorCode(error: unknown): string | null {
  const data = getApiErrorData(error);
  return data?.code ?? null;
}

/** Extract a machine-readable public error discriminator from an API error. */
export function getApiErrorType(error: unknown): string | null {
  const data = getApiErrorData(error);
  return data?.metadata?.errorType ?? null;
}
