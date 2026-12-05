import { z } from 'zod';

import { WhoamiResponseSchema } from '@factory/common/api/cli';

import type { StoredCredentials } from '../storage/common/types';

export const WhoamiIdentitySchema = WhoamiResponseSchema.pick({
  region: true,
  inferenceRegion: true,
  isOnPrem: true,
  premBaseHostV2: true,
  isEnterprise: true,
  principalKind: true,
});

const StoredCredentialsInputSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  active_organization_id: z.string().nullable().optional(),
  // The pin is advisory: a malformed one reads as "no pin" and the blocking
  // whoami populate rewrites it, instead of failing the parse and reading the
  // credentials it rides with as absent.
  whoami: WhoamiIdentitySchema.nullable().optional().catch(null),
  // Released credentials stored only the region at the top level. Accept it
  // as input so existing regional users keep their routing pin, but never emit
  // it from the canonical credentials shape below.
  region: WhoamiIdentitySchema.shape.region.nullable().optional().catch(null),
});

/**
 * Schema for stored credentials.
 * Matches the CLI's existing StoredAuth format for compatibility.
 */
export const StoredCredentialsSchema: z.ZodType<
  StoredCredentials,
  z.ZodTypeDef,
  unknown
> = StoredCredentialsInputSchema.transform(
  ({ region, whoami, ...credentials }): StoredCredentials => ({
    ...credentials,
    ...(whoami !== undefined
      ? { whoami }
      : region !== undefined
        ? { whoami: region === null ? null : { region } }
        : {}),
  })
);

/**
 * An update the credential file could not take, kept beside it in
 * `auth.v2.pending` and encrypted with the same key. `replaces` is the
 * SHA-256 of the refresh token of the login the file holds: the update
 * stands only while the file still holds that login.
 */
export const PendingCommitSchema = z.object({
  replaces: z.string(),
  credentials: StoredCredentialsSchema,
});

/**
 * Schema for WorkOS JWT payload.
 * Based on actual WorkOS token structure.
 */
export const WorkOSJwtPayloadSchema = z.object({
  // Standard JWT claims
  iss: z.string().optional(),
  sub: z.string(),
  jti: z.string().optional(),
  exp: z.number().optional(),
  iat: z.number().optional(),

  // WorkOS user fields
  object: z.literal('user').optional(),
  id: z.string().optional(),
  email: z.string(),
  first_name: z.string().nullable().optional(),
  last_name: z.string().nullable().optional(),
  email_verified: z.boolean().optional(),
  profile_picture_url: z.string().nullable().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),

  // Organization fields (org_id = WorkOS internal, external_org_id = our Firestore org ID)
  org_id: z.string().optional(),
  external_org_id: z.string().optional(),
  sid: z.string().optional(),

  // Role/permissions
  role: z.string().optional(),
  roles: z.array(z.string()).optional(),
  permissions: z.array(z.string()).optional(),
});
