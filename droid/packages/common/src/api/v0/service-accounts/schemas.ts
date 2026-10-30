import { z } from 'zod';

import { ApiKeyExpiresAtSchema } from '../../../factoryApiKeys/schemas';
import { ServiceAccountConfigSchema } from '../../service-accounts/schemas';

export const ServiceAccountIdParamSchema = z
  .object({
    serviceAccountId: z.string().min(1).describe('Service account ID'),
  })
  .strict();

export const ServiceAccountApiKeyParamSchema = z
  .object({
    serviceAccountId: z.string().min(1).describe('Service account ID'),
    keyId: z.string().min(1).describe('API key ID'),
  })
  .strict();

export const ServiceAccountApiKeyV0Schema = z
  .object({
    id: z.string().min(1).describe('API key ID'),
    name: z.string().min(1).describe('Human-readable name for the key'),
    fingerprint: z
      .string()
      .min(1)
      .describe('Non-reversible suffix for display'),
    createdAt: z
      .number()
      .describe('Unix epoch milliseconds when the key was created'),
    expiresAt: z
      .number()
      .optional()
      .describe('Unix epoch milliseconds when the key expires, if set'),
    isRevoked: z.boolean().describe('Whether the key has been revoked'),
    revokedAt: z
      .number()
      .optional()
      .describe('Unix epoch milliseconds when the key was revoked, if revoked'),
  })
  .strict();

export const ServiceAccountApiKeyListResponseSchema = z
  .object({
    apiKeys: z.array(ServiceAccountApiKeyV0Schema),
  })
  .strict();

export const CreatedServiceAccountApiKeyV0Schema = z
  .object({
    id: z.string().min(1).describe('API key ID'),
    value: z
      .string()
      .min(1)
      .describe('One-time presentation key value, returned only on creation'),
    fingerprint: z
      .string()
      .min(1)
      .describe('Non-reversible suffix for display'),
    name: z.string().min(1).describe('Human-readable name for the key'),
    expiresAt: z
      .number()
      .optional()
      .describe('Unix epoch milliseconds when the key expires, if set'),
  })
  .strict();

export const CreatedServiceAccountApiKeyV0ResponseSchema = z
  .object({
    apiKey: CreatedServiceAccountApiKeyV0Schema,
  })
  .strict();

// Optional new expiry for the rotated key; omit to mint a non-expiring
// replacement. Uses the shared `ApiKeyExpiresAtSchema` so expiry validation
// stays consistent across every create/rotate path.
export const RotateServiceAccountApiKeyRequestSchema = z
  .object({
    expiresAt: ApiKeyExpiresAtSchema,
    gracePeriodMinutes: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe(
        'How long (0-10 minutes) the rotated-from key stays valid after rotation. Omit or 0 revokes it immediately. Rejected with a 400 if the key would expire before the grace window ends (the grace period never extends a key lifetime).'
      ),
  })
  .strict();

// ---------------------------------------------------------------------------
// Service account lifecycle schemas
// ---------------------------------------------------------------------------

/**
 * Public-API shape for a service account. Derived from the internal
 * `ServiceAccountConfigSchema` via `.omit()` so new fields added to the
 * internal schema automatically propagate here. Only `firestoreOrgId`
 * and `agentConfig` (internal-only) are stripped, and timestamps are
 * narrowed from `z.unknown()` to `z.number()` (Unix epoch ms) for a
 * stable public contract — matching the v0 api-keys convention.
 *
 * To add a new public field: add it to `ServiceAccountConfigSchema` in
 * `packages/common/src/api/service-accounts/schemas.ts`. It will appear
 * in the v0 response automatically. If the field is internal-only, add
 * it to the `.omit()` call below.
 */
export const ServiceAccountV0Schema = ServiceAccountConfigSchema.omit({
  firestoreOrgId: true,
  agentConfig: true,
}).extend({
  createdAt: z
    .number()
    .describe('Unix epoch milliseconds when the service account was created'),
  updatedAt: z
    .number()
    .optional()
    .describe(
      'Unix epoch milliseconds when the service account was last updated'
    ),
});

export const ServiceAccountV0ResponseSchema = z
  .object({
    serviceAccount: ServiceAccountV0Schema,
  })
  .strict();

export const ServiceAccountV0ListResponseSchema = z
  .object({
    serviceAccounts: z.array(ServiceAccountV0Schema),
  })
  .strict();
