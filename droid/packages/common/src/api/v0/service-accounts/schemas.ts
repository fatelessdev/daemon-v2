import { z } from 'zod';

import { ApiKeyExpiresAtSchema } from '../../../factoryApiKeys/schemas';
import {
  DirectoryServiceAccountAccessReadSchema,
  ServiceAccountConfigSchema,
} from '../../service-accounts/schemas';
import { FactoryApiKeyMetadataV0Schema } from '../factory-api-keys/schemas';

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

// `kind` is a plain string so a creator kind added later does not fail an
// older client's parse.
const ServiceAccountApiKeyCreatorV0Schema = z.object({
  kind: z
    .string()
    .min(1)
    .describe(
      'Who created the key. `member`: the organization member named by `userId`. More kinds may be added; treat an unrecognized kind as an unknown creator.'
    ),
  userId: z
    .string()
    .min(1)
    .optional()
    .describe('ID of the member who created the key, when `kind` is `member`'),
});

export const ServiceAccountApiKeyV0Schema = z.object({
  ...FactoryApiKeyMetadataV0Schema.shape,
  createdBy: ServiceAccountApiKeyCreatorV0Schema.nullable()
    .optional()
    .describe(
      'Who created the key, or `null` when that is unknown. Absent on keys created before Factory recorded key creators.'
    ),
});

export const ServiceAccountApiKeyListResponseSchema = z.object({
  apiKeys: z.array(ServiceAccountApiKeyV0Schema),
});

const CreatedServiceAccountApiKeyV0Schema = z.object({
  id: z.string().min(1).describe('API key ID'),
  value: z
    .string()
    .min(1)
    .describe('One-time presentation key value, returned only on creation'),
  fingerprint: z.string().min(1).describe('Non-reversible suffix for display'),
  name: z.string().min(1).describe('Human-readable name for the key'),
  expiresAt: z
    .number()
    .optional()
    .describe('Unix epoch milliseconds when the key expires, if set'),
});

export const CreatedServiceAccountApiKeyV0ResponseSchema = z.object({
  apiKey: CreatedServiceAccountApiKeyV0Schema,
});

// Optional new expiry for the rotated key; omit to mint a non-expiring
// replacement (or one bounded by the org's API key lifetime cap, when set).
// Uses the shared `ApiKeyExpiresAtSchema` so expiry validation stays
// consistent across every create/rotate path.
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
 * internal schema automatically propagate here. Internal organization and
 * agent config fields are stripped, timestamps are narrowed from
 * `z.unknown()` to `z.number()` (Unix epoch ms) for a stable public
 * contract — matching the v0 api-keys convention — and the write limits on
 * `name` and `description` are dropped, since a response publishes none.
 *
 * To add a new public field: add it to `ServiceAccountConfigSchema` in
 * `packages/common/src/api/service-accounts/schemas.ts`. It will appear
 * in the v0 response automatically. If the field is internal-only, add
 * it to the `.omit()` call below.
 *
 * Some stored accounts carry only a name, so status, creator, and creation
 * time are optional here.
 *
 * The internal schema is strict; `.strip()` opens this response so a client
 * built against it keeps parsing when a field is added.
 */
export const ServiceAccountV0Schema = ServiceAccountConfigSchema.omit({
  firestoreOrgId: true,
  agentConfig: true,
})
  .extend({
    name: z
      .string()
      .min(1)
      .describe(
        'Service account name. Immutable and unique in the organization.'
      ),
    description: z.string().optional().describe('Service account description'),
    agentProfileId: ServiceAccountConfigSchema.shape.agentProfileId.describe(
      'ID of the agent profile that runs as this service account (`default` for Org Default). Absent on an account no agent profile owns. Not available on self-hosted deployments.'
    ),
    displayName: ServiceAccountConfigSchema.shape.displayName.describe(
      'Label of the custom agent profile that runs as this service account; `name` stays the immutable identifier. Absent on every other account, and while custom agent profiles are not enabled for the organization.'
    ),
    ownerUserIds: ServiceAccountConfigSchema.shape.ownerUserIds.describe(
      "IDs of the members who own the service account, who may manage it without the Manager role. Absent when it has no owners and while service account owners are not enabled for the organization. An agent profile's service account lists none here: the profile's owners own it."
    ),
    locked: ServiceAccountConfigSchema.shape.locked.describe(
      "Whether the service account is locked. While it is locked, only its owners and organization Owners may change it. Absent means unlocked, and the field is absent while service account owners are not enabled for the organization. For an agent profile's service account, the profile's lock applies instead and any value stored here has no effect."
    ),
    access: DirectoryServiceAccountAccessReadSchema.nullable()
      .optional()
      .describe(
        "Who may run as or act as a standalone service account besides Managers and its owners: members of any listed directory group, plus the listed users. `null` means everyone, and so does absent, which also means access was never set. For an account a custom agent profile runs as, the profile's current access applies instead, and this stored copy may lag behind it. Also absent while service account access is not enabled for the organization."
      ),
    status: ServiceAccountConfigSchema.shape.status
      .optional()
      .describe(
        'Absent on an account stored without a status, which cannot authenticate. More values may be added; treat a value you do not know as unknown.'
      ),
    createdBy: ServiceAccountConfigSchema.shape.createdBy
      .optional()
      .describe(
        'ID of the user who created the service account. Absent on an account stored without one.'
      ),
    createdAt: z
      .number()
      .optional()
      .describe(
        'Unix epoch milliseconds when the service account was created. Absent on an account stored without a creation time.'
      ),
    updatedAt: z
      .number()
      .optional()
      .describe(
        'Unix epoch milliseconds when the service account was last updated'
      ),
  })
  .strip();

export const ServiceAccountV0ResponseSchema = z.object({
  serviceAccount: ServiceAccountV0Schema,
});

export const ServiceAccountV0ListResponseSchema = z.object({
  serviceAccounts: z.array(ServiceAccountV0Schema),
});
