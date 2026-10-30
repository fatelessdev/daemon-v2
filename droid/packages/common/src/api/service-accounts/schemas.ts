import { z } from 'zod';

import { isPostgresText } from '@factory/droid-sdk-core/protocol/shared';

import {
  SERVICE_ACCOUNT_GIT_CREDENTIAL_INTEGRATIONS,
  SERVICE_ACCOUNT_NAME_PATTERN,
  SERVICE_ACCOUNT_NAME_RULE_MESSAGE,
} from './constants';
import { ServiceAccountStatus } from './enums';
import { ApiKeyExpiresAtSchema } from '../../factoryApiKeys/schemas';

export const PrincipalKindSchema = z.enum(['human', 'service']);

export const PrincipalRefSchema = z.object({
  kind: PrincipalKindSchema,
  id: z.string().min(1),
});

export const ServiceAccountConfigSchema = z
  .object({
    id: z.string().min(1),
    firestoreOrgId: z.string().min(1),
    name: z.string().trim().min(1).max(128),
    description: z.string().trim().max(1024).optional(),
    status: z.nativeEnum(ServiceAccountStatus),
    createdBy: z.string().min(1),
    agentConfig: z.unknown().optional(),
    // Teams the service account is linked to, mirrored onto its config doc by
    // the team-link handlers. Exposed so callers can tell a team-linked
    // account from an unlinked one without a read per account.
    teamIds: z.array(z.string()).optional(),
    // wrappedDEK + encryptionVersion intentionally omitted: CMEK key
    // material never crosses the API boundary (mirrors how
    // FirestoreUserProfile.wrappedDEK is stripped from the FactoryUser
    // shape in serializeUser).
    createdAt: z.unknown().optional(),
    updatedAt: z.unknown().optional(),
  })
  .strict();

/**
 * Statuses a caller may set directly on a service account via create/update.
 * `deleted` is intentionally excluded — it must only be set via the DELETE
 * endpoint, which runs computer teardown, git-credential purge, and the
 * Deleted audit intent. Allowing `deleted` through PATCH would bypass all
 * of that and also let callers sidestep the SA create cap by minting
 * deleted SAs.
 */
const ServiceAccountMutableStatusSchema = z.enum([
  ServiceAccountStatus.Active,
  ServiceAccountStatus.Inactive,
]);

const ServiceAccountDescriptionRequestSchema = z
  .string()
  .trim()
  .max(1024)
  .refine(isPostgresText, {
    message:
      'Description must contain well-formed Unicode and no U+0000 characters',
  })
  .describe(
    'Service account description. Must contain well-formed Unicode and no U+0000 characters.'
  );

export const CreateServiceAccountRequestSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(SERVICE_ACCOUNT_NAME_PATTERN, SERVICE_ACCOUNT_NAME_RULE_MESSAGE),
    description: ServiceAccountDescriptionRequestSchema.optional(),
    status: ServiceAccountMutableStatusSchema,
  })
  .strict();

// SA names are immutable.
export const UpdateServiceAccountRequestSchema = z
  .object({
    description: ServiceAccountDescriptionRequestSchema.optional(),
    status: ServiceAccountMutableStatusSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one service account field must be provided',
  });

export const ServiceAccountResponseSchema = z
  .object({
    serviceAccount: ServiceAccountConfigSchema,
  })
  .strict();

export const ServiceAccountListResponseSchema = z
  .object({
    serviceAccounts: z.array(ServiceAccountConfigSchema),
  })
  .strict();

/**
 * A service account any member may pick as an automation's run identity.
 * Only what the picker shows: the rest of the config stays with the Managers
 * who configure service accounts.
 */
export const ServiceAccountRunAsOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional().catch(undefined),
  status: z
    .nativeEnum(ServiceAccountStatus)
    .catch(ServiceAccountStatus.Inactive),
});

export const ServiceAccountRunAsOptionsResponseSchema = z.object({
  // One unreadable account must not fail the whole list
  // (docs/api-compatibility.md, "Lists").
  serviceAccounts: z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter(
            (item) => ServiceAccountRunAsOptionSchema.safeParse(item).success
          )
        : value,
    z.array(ServiceAccountRunAsOptionSchema)
  ),
});

export const CreateServiceAccountApiKeyRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    expiresAt: ApiKeyExpiresAtSchema,
  })
  .strict();

export const CreatedServiceAccountApiKeySchema = z
  .object({
    id: z.string().min(1),
    value: z.string().min(1),
    fingerprint: z.string().min(1),
    name: z.string().min(1),
  })
  .strict();

export const CreatedServiceAccountApiKeyResponseSchema = z
  .object({
    apiKey: CreatedServiceAccountApiKeySchema,
  })
  .strict();

export const ServiceAccountApiKeyListItemSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    fingerprint: z.string().min(1),
    createdAt: z.unknown().optional(),
    expiresAt: z.number().optional(),
    /** True once the key has been revoked (soft-deleted). */
    isRevoked: z.boolean().optional(),
    /** Epoch-ms timestamp of revocation, when revoked. */
    revokedAt: z.number().optional(),
  })
  .strict();

export const ServiceAccountApiKeyListResponseSchema = z
  .object({
    apiKeys: z.array(ServiceAccountApiKeyListItemSchema),
  })
  .strict();

/** Terminal native account deletion acknowledgment; retained identity is not returned. */
export const DeletedServiceAccountResponseSchema = z.object({
  id: z.string(),
  deleted: z.boolean(),
});
/** Native key revocation acknowledgment; the erased credential is never returned. */
export { DeletedServiceAccountResponseSchema as DeletedServiceAccountApiKeyResponseSchema };

/** Validates integrations that accept service-owned Git credentials. */
export const ServiceAccountGitCredentialIntegrationSchema = z.enum(
  SERVICE_ACCOUNT_GIT_CREDENTIAL_INTEGRATIONS
);

/**
 * Commit author name pinned on a service-owned Git credential. An empty
 * string clears a previously pinned value. Control characters are rejected
 * because the value is written into the computer's Git config.
 */
const GitCommitAuthorNameSchema = z
  .string()
  .trim()
  .max(256)
  .refine(
    (value) =>
      !Array.from(value).some((char) => {
        const code = char.charCodeAt(0);
        return code <= 0x1f || code === 0x7f || char === '<' || char === '>';
      }),
    'Invalid commit author name'
  );

/**
 * Commit author email pinned on a service-owned Git credential. An empty
 * string clears a previously pinned value.
 */
const GitCommitAuthorEmailSchema = z
  .string()
  .trim()
  .max(320)
  .refine(
    (value) => value === '' || z.string().email().safeParse(value).success,
    'Invalid commit author email'
  );

/**
 * Validates a request to set one service-owned Git token, or to change only
 * the pinned commit author of a stored one (token omitted).
 */
export const SetServiceAccountGitCredentialRequestSchema = z.object({
  integration: ServiceAccountGitCredentialIntegrationSchema,
  /** Omitted only to update the commit author of an existing credential. */
  token: z.string().min(1).optional(),
  /** Omitted keeps the stored value; an empty string clears it. */
  commitAuthorName: GitCommitAuthorNameSchema.optional(),
  /** Omitted keeps the stored value; an empty string clears it. */
  commitAuthorEmail: GitCommitAuthorEmailSchema.optional(),
});

/**
 * UI-safe credential metadata. Encrypted tokens never cross the API boundary;
 * callers receive only the resolved identity, host, and timestamps.
 */
export const ServiceAccountGitCredentialMetadataSchema = z.object({
  // Readers preserve unknown providers; UIs render only supported integrations.
  integration: z.string(),
  host: z.string(),
  username: z.string(),
  gitlabUsername: z.string().optional(),
  /** Commit author name an admin pinned for this credential. */
  commitAuthorName: z.string().optional(),
  /** Commit author email an admin pinned for this credential. */
  commitAuthorEmail: z.string().optional(),
  /**
   * Commit email of the account the token authenticates as, read from the
   * provider when the token was saved. Used when no email is pinned.
   */
  tokenOwnerEmail: z.string().optional(),
  createdAt: z.unknown().optional(),
  updatedAt: z.unknown().optional(),
});

/** Validates the API response for one service-owned Git credential. */
export const ServiceAccountGitCredentialMetadataResponseSchema = z.object({
  gitCredential: ServiceAccountGitCredentialMetadataSchema,
});

/** Validates the API response listing service-owned Git credentials. */
export const ServiceAccountGitCredentialListResponseSchema = z.object({
  gitCredentials: z.array(ServiceAccountGitCredentialMetadataSchema),
  supportedIntegrations: z.array(z.string()).optional(),
  gitlabSelfHostedHost: z.string().optional(),
});
