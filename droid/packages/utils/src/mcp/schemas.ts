import z from 'zod';

import { AuthorizationResponseIssuerParameterSchema } from '@factory/droid-sdk-core/protocol/droid';

/**
 * A redirect's result as a browser-side relay hands it to a session. An
 * omitted `issuerParameter` means the sender did not read the redirect's
 * parameters or, on a failure, that the sender wrote the failure before it
 * recorded an observation.
 */
export const McpOAuthCompletionSchema = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    code: z.string().min(1),
    state: z.string().min(1),
    issuerParameter: AuthorizationResponseIssuerParameterSchema.optional(),
  }),
  z.object({
    success: z.literal(false),
    error: z.string().min(1),
    errorDescription: z.string().optional(),
    state: z.string().min(1),
    issuerParameter: AuthorizationResponseIssuerParameterSchema.optional(),
  }),
]);
