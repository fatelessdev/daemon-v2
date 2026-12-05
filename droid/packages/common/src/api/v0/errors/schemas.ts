import { z } from 'zod';

export const ErrorSchema = z
  .object({
    detail: z.string().describe('Human-readable error message'),
    status: z.number().describe('HTTP status code'),
    title: z.string().describe('HTTP status title'),
    metadata: z
      .record(z.unknown())
      .optional()
      .describe('Additional error metadata'),
  })
  .strict();

export const FrameworkValidationErrorSchema = z
  .object({
    message: z.string().describe('Request validation error'),
    errors: z
      .array(z.unknown())
      .optional()
      .describe('Framework validation issues, when available'),
  })
  .strict();

const ErrorResponseFieldsSchema = ErrorSchema.extend({
  requestId: z
    .string()
    .optional()
    .describe('Request identifier to include when contacting support'),
  code: z
    .string()
    .optional()
    .describe('Stable machine-readable error code, when one applies'),
  displayToUser: z
    .boolean()
    .optional()
    .describe('True when detail is curated copy that is safe to show users'),
}).strip();

// Documentation-only: the published error body, with the optional fields
// runtime adds to ErrorSchema's. Parsers keep using ErrorSchema so their
// parsed output keeps its shape. The body stays open because SDKs generated
// from a closed schema would reject a newer server's errors.
export const DocumentedErrorResponseSchema = ErrorResponseFieldsSchema.extend({
  error: ErrorResponseFieldsSchema.optional().describe(
    'The same error fields, for clients that only read body.error'
  ),
}).passthrough();
