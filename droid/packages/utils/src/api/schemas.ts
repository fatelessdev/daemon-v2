import { z } from 'zod';

/**
 * A code that is not a zod-style identifier is not a schema issue code, and
 * it could carry arbitrary text, so the issue is dropped.
 */
export const ApiValidationIssueSchema = z.object({
  code: z.string().regex(/^[a-z_]+$/),
  path: z.array(z.union([z.string(), z.number()])),
});

/** A request-validation rejection body, read only for its `errors` list. */
export const ApiValidationErrorDataSchema = z.object({
  errors: z.array(z.unknown()),
});
