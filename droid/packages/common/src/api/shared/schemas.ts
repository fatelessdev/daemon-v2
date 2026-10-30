import { z } from 'zod';

/**
 * Base credential fields shared by both token and apiKey auth.
 * activeOrganizationId is optional for backwards compatibility with
 * older clients; new clients should always include it.
 */
const BaseCredentialFields = {
  /** Active organization ID for sub-org support */
  activeOrganizationId: z.string().min(1).optional(),
};

/**
 * Authentication credential schema -- exactly one of token (JWT) or apiKey must be set.
 * Used by relay auth, backend middleware, and daemon connections.
 */
export const AuthCredentialSchema = z.union([
  z.object({
    /** WorkOS JWT access token */
    token: z.string().min(1),
    apiKey: z.never().optional(),
    ...BaseCredentialFields,
  }),
  z.object({
    token: z.never().optional(),
    /** Factory API key (fk-*) */
    apiKey: z.string().min(1),
    ...BaseCredentialFields,
  }),
]);
