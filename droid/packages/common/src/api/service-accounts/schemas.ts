import { z } from 'zod';

import {
  filterInvalidArrayEntries,
  isPostgresText,
} from '@factory/droid-sdk-core/protocol/shared';

import { ApiKeyExpiresAtSchema } from '../../factoryApiKeys/schemas';
import {
  AGENT_PROFILE_ACCESS_GROUPS_MAX,
  AGENT_PROFILE_ACCESS_ROLES,
  AGENT_PROFILE_ACCESS_USER_ID_MAX_LENGTH,
  AGENT_PROFILE_ACCESS_USERS_MAX,
} from '../organization/agent-profiles/constants';
import { AgentProfileGroupSource } from '../organization/agent-profiles/enums';
import {
  OWNER_USER_ID_MAX_LENGTH,
  OWNER_USER_IDS_MAX,
  SERVICE_ACCOUNT_GIT_CREDENTIAL_INTEGRATIONS,
  SERVICE_ACCOUNT_NAME_PATTERN,
  SERVICE_ACCOUNT_NAME_RULE_MESSAGE,
} from './constants';
import { ServiceAccountStatus } from './enums';

export const PrincipalKindSchema = z.enum(['human', 'service']);

/** One individually listed user in `ServiceAccountAccessSchema`. */
export const ServiceAccountAccessUserIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(AGENT_PROFILE_ACCESS_USER_ID_MAX_LENGTH);

function hasKnownAccessGroupId({
  source,
  id,
}: {
  source: AgentProfileGroupSource;
  id: string;
}): boolean {
  return (
    source !== AgentProfileGroupSource.Role ||
    AGENT_PROFILE_ACCESS_ROLES.some((role) => role.id === id)
  );
}

const AccessGroupWriteSchema = z.object({
  source: z.nativeEnum(AgentProfileGroupSource),
  id: z.string().trim().min(1).max(256).refine(isPostgresText, {
    message:
      'Group IDs must contain well-formed Unicode and no U+0000 characters',
  }),
});

const DirectoryAccessGroupSourceSchema = z.nativeEnum({
  Directory: AgentProfileGroupSource.Directory,
} as const);

function accessWriteSchema(
  group: z.ZodType<{ source: AgentProfileGroupSource; id: string }>
) {
  // Keep groups in user-only lists for readers predating userIds.
  return z
    .object({
      groups: z
        .array(group)
        .max(AGENT_PROFILE_ACCESS_GROUPS_MAX)
        .refine(
          (groups) =>
            new Set(groups.map(({ source, id }) => `${source}:${id}`)).size ===
            groups.length,
          { message: 'Access groups must be unique' }
        )
        .default([]),
      userIds: z
        .array(ServiceAccountAccessUserIdSchema)
        .max(AGENT_PROFILE_ACCESS_USERS_MAX)
        .refine((userIds) => new Set(userIds).size === userIds.length, {
          message: 'Access users must be unique',
        })
        .optional(),
    })
    .refine(
      ({ groups, userIds }) => groups.length + (userIds?.length ?? 0) > 0,
      {
        message: 'Access must name at least one group or user',
      }
    );
}

/**
 * Who may use a service account or agent profile: listed directory groups
 * and individual users, plus organization roles for agent profiles. Absent
 * access means everyone, so a write naming no one is rejected instead.
 */
export const ServiceAccountAccessSchema = accessWriteSchema(
  AccessGroupWriteSchema.refine(hasKnownAccessGroupId, {
    message: 'Unknown agent profile access role',
    path: ['id'],
  })
);

export const DirectoryServiceAccountAccessSchema = accessWriteSchema(
  AccessGroupWriteSchema.extend({ source: DirectoryAccessGroupSourceSchema })
);

export const DirectoryServiceAccountAccessReadSchema = z.object({
  groups: filterInvalidArrayEntries(
    z.object({
      source: DirectoryAccessGroupSourceSchema.describe(
        'Where the group comes from. More values may be added; treat a value you do not know as unknown.'
      ),
      id: z
        .string()
        .describe(
          'Stable group ID from the source, so a renamed group keeps its access'
        ),
    })
  ).default([]),
  userIds: z.array(z.string()).optional(),
});

// Keep the published row an object with two required strings. Validate both
// fields before skipping unknown sources or organization roles.
const AccessGroupReadSchema = z.object({
  source: z
    .string()
    .describe(
      'Where the group comes from: directory or role. More values may be added; treat a value you do not know as unknown.'
    ),
  id: z
    .string()
    .describe('Stable directory group ID or exact organization role'),
});

function isKnownAccessGroup(
  group: z.infer<typeof AccessGroupReadSchema>
): group is { source: AgentProfileGroupSource; id: string } {
  return (
    (group.source === AgentProfileGroupSource.Directory ||
      group.source === AgentProfileGroupSource.Role) &&
    hasKnownAccessGroupId({ source: group.source, id: group.id })
  );
}

/**
 * `ServiceAccountAccessSchema` as a response reads it. Its limits and
 * uniqueness rules are the writer's to enforce, so a newer server may raise
 * them. An unknown group source or role is skipped, but the access object
 * remains restricted even when none of its rows are recognized.
 */
export const ServiceAccountAccessReadSchema = z.object({
  groups: z
    .array(AccessGroupReadSchema)
    .transform((groups) => groups.filter(isKnownAccessGroup))
    .default([]),
  userIds: z.array(z.string()).optional(),
});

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
    // Set by the server when the account is the identity of an agent profile
    // (`default` for Org Default), so callers can tell a custom profile's
    // account, which service account pickers and lists hide, from the rest.
    agentProfileId: z.string().optional(),
    // Mutable label for a profile-owned account; `name` remains immutable.
    displayName: z.string().optional(),
    // Members who may view and edit the account without being Managers. An
    // agent profile's owners also own its account but are not listed here.
    ownerUserIds: z.array(z.string()).optional(),
    // While true, only the account's owners and Admins may change it. Absent
    // means unlocked. An agent profile's account follows its profile's lock
    // instead and never stores one.
    locked: z.boolean().optional(),
    // Who may run as or act as the account besides Managers and its owners.
    // `null` was written on purpose and means everyone. Absent means never
    // written: everyone for an account no custom profile owns, and the
    // profile's own access for one that a custom profile owns, so an account
    // whose access was never copied over does not open up.
    access: ServiceAccountAccessReadSchema.nullable().optional(),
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

/**
 * Human members named as owners of a service account or agent profile, by
 * user id. Shared by both resources so their limits stay the same.
 */
export const OwnerUserIdsSchema = z
  .array(z.string().trim().min(1).max(OWNER_USER_ID_MAX_LENGTH))
  .max(OWNER_USER_IDS_MAX)
  .refine((userIds) => new Set(userIds).size === userIds.length, {
    message: 'Owners must be unique',
  });

/**
 * Body for `PUT /api/service-accounts/{id}/owners`: the full owners list,
 * replacing the stored one. An empty list clears it.
 */
export const UpdateServiceAccountOwnersRequestSchema = z.object({
  ownerUserIds: OwnerUserIdsSchema.describe(
    `The full list of owners, replacing the stored one: at most ${OWNER_USER_IDS_MAX} unique user IDs of active members. People already listed are kept even if they have since left. An empty list removes every owner.`
  ),
});

/**
 * Body for `PUT /api/service-accounts/{id}/access`: the full access,
 * replacing the stored one. `null` opens the account to everyone.
 */
export const UpdateServiceAccountAccessRequestSchema = z.object({
  access: DirectoryServiceAccountAccessSchema.nullable().describe(
    `Who may run as or act as the service account besides Managers and its owners, replacing the stored access: members of any listed directory group (at most ${AGENT_PROFILE_ACCESS_GROUPS_MAX}), plus the listed users (at most ${AGENT_PROFILE_ACCESS_USERS_MAX} active members). It must name at least one group or user. \`null\` opens the account to everyone.`
  ),
});

/** Body for `PUT /api/service-accounts/{id}/lock`. */
export const UpdateServiceAccountLockRequestSchema = z.object({
  locked: z
    .boolean()
    .describe(
      'Whether to lock the service account. While locked, only its owners and organization Owners may change it.'
    ),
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
  /** Set when the account is an agent profile's identity. */
  agentProfileId: z.string().optional().catch(undefined),
  /** The profile-owned account's label; `name` stays its immutable id. */
  displayName: z.string().optional().catch(undefined),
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
    /** Epoch-ms expiry the key was stored with, including one the org's lifetime cap supplied. */
    expiresAt: z.number().optional(),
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
    /**
     * Epoch milliseconds of the most recent observed successful validation
     * of this key's credential. Absent on keys never observed since
     * tracking began: absent means unknown, not never used.
     */
    lastAuthenticatedAt: z.number().optional(),
    /**
     * Creation-context marker: true only when this key was minted by a
     * tracking-enabled backend on a selected personal or service-account
     * path. Absent on legacy rows and keys with unknown history - it is
     * creation context, not tracking capability.
     */
    createdWithAuthTracking: z.boolean().optional(),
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

/** Revocation acknowledgment; the erased token is never returned. */
export const RevokedServiceAccountGitCredentialResponseSchema = z.object({
  // Readers preserve unknown providers, as in the credential metadata.
  integration: z.string(),
  deleted: z.literal(true),
});

/** Validates the API response listing service-owned Git credentials. */
export const ServiceAccountGitCredentialListResponseSchema = z.object({
  gitCredentials: z.array(ServiceAccountGitCredentialMetadataSchema),
  supportedIntegrations: z.array(z.string()).optional(),
  gitlabSelfHostedHost: z.string().optional(),
});
