import { z } from 'zod';

import { HttpStatusCode } from '@factory/logging/errors';

import { ApiError } from './errors';
import {
  ApiValidationErrorDataSchema,
  ApiValidationIssueSchema,
} from './schemas';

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
 * The `code` and `path` of each schema issue in a request-validation
 * rejection body (`{ message, errors: ZodIssue[] }`, the shape next-rest-
 * framework answers with), skipping entries of any other shape. Issue
 * messages and code-specific extras are dropped: they can quote the rejected
 * value. Takes the body rather than an `ApiError` because the error message
 * is built from it before the error exists.
 */
export function getApiValidationIssues(
  data: unknown
): z.infer<typeof ApiValidationIssueSchema>[] {
  const parsed = ApiValidationErrorDataSchema.safeParse(data);
  if (!parsed.success) return [];
  return parsed.data.errors.flatMap((issue) => {
    const result = ApiValidationIssueSchema.safeParse(issue);
    return result.success ? [result.data] : [];
  });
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

/**
 * Whether the server refused the request with HTTP 403. An access or
 * organization policy refusal stands until someone changes it, so asking again
 * on a timer or on every return to the window only repeats it.
 */
export function isApiForbiddenError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError && error.statusCode === HttpStatusCode.Forbidden
  );
}

/**
 * Whether the server refused the request with a 4xx, HTTP 429 included: a
 * refusal of this request, not a failure of the server or of the transport.
 */
export function isApiClientError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.statusCode >= HttpStatusCode.BadRequest &&
    error.statusCode < HttpStatusCode.InternalServerError
  );
}

/** The backend marks an error whose `detail` is curated user-facing copy. */
export function isCuratedApiError(error: unknown): error is ApiError {
  if (!(error instanceof ApiError)) {
    return false;
  }
  const data = error.response?.data;
  return (
    !!data &&
    typeof data === 'object' &&
    (data as { displayToUser?: unknown }).displayToUser === true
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
