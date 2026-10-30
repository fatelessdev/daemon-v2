/**
 * Shared helper for parsing JSON API responses with Zod schema validation.
 */

import { HttpStatusCode, ResponseError } from '@factory/logging/errors';

import type { z } from 'zod';

/**
 * Parse raw response text as JSON.
 *
 * @param text Raw response text
 * @param context Human-readable context for error messages (e.g. "token response")
 * @param statusCode Failure status at the caller's boundary; malformed upstream data defaults to 502.
 * @throws ResponseError whose cause keeps only the syntax error's stack and location, never response contents.
 */
function parseJsonText(
  text: string,
  context: string,
  statusCode: HttpStatusCode = HttpStatusCode.BadGateway
): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // V8 can quote credentials in a SyntaxError. Retain only its stack and location.
    const location = err.message.match(
      /(?:position \d+|line \d+ column \d+)/u
    )?.[0];
    const message = location ? `Invalid JSON at ${location}` : 'Invalid JSON';
    err.stack = err.stack?.replace(err.message, message);
    err.message = message;
    throw new ResponseError(`Failed to parse ${context}`, statusCode, {
      cause: err,
    });
  }
}

/**
 * Parse a raw response text as JSON and validate against a Zod schema.
 *
 * @param text Raw response text
 * @param schema Zod schema to validate against
 * @param context Human-readable context for error messages (e.g. "token response")
 * @param statusCode Failure status at the caller's boundary; malformed upstream data defaults to 502.
 * @returns Validated and typed data
 * @throws ResponseError with safe syntax/schema details, never response contents.
 */
export function parseJsonResponse<T>(
  text: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  context: string,
  statusCode: HttpStatusCode = HttpStatusCode.BadGateway
): T {
  const result = schema.safeParse(parseJsonText(text, context, statusCode));
  if (!result.success) {
    throw new ResponseError(`Invalid ${context}`, statusCode, {
      errorMessage: result.error.issues
        .map(
          (issue) =>
            `${issue.path.join('.') || '<root>'}: ${issue.code}${issue.code === 'invalid_type' ? ` (expected ${issue.expected})` : ''}`
        )
        .join(', '),
    });
  }
  return result.data;
}
