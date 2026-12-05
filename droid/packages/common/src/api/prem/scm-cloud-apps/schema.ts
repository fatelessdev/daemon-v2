import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

const nonEmptyString = z.string().min(1);
/**
 * Prem shows these fields to every member, so they must look like an
 * identifier: an entry that puts key material or free text there is invalid
 * instead of being displayed.
 */
const publicIdentifier = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);

/**
 * One provider's vault entry, which the customer writes. Unknown keys are
 * dropped, so an entry written for a newer release still parses.
 */
const ScmCloudAppBaseSchema = z.object({
  clientId: publicIdentifier,
  clientSecret: nonEmptyString,
});

/** The GitHub App; every field installations, tokens and webhooks need. */
export const GithubScmAppSchema = wireRole(
  ScmCloudAppBaseSchema.extend({
    // Vault JSON may hold the numeric App ID as a number or a string.
    appId: z
      .union([
        z.string().regex(/^[1-9]\d*$/),
        z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      ])
      .transform(String),
    slug: publicIdentifier,
    privateKey: nonEmptyString,
    webhookSecret: nonEmptyString,
    oauthDuringInstall: z.boolean().optional(),
  }),
  'write'
);

/** GitLab and Bitbucket Cloud apps. */
export const OAuthClientScmAppSchema = wireRole(ScmCloudAppBaseSchema, 'write');

export const AzureDevOpsScmAppSchema = wireRole(
  ScmCloudAppBaseSchema.extend({ tenantId: publicIdentifier.optional() }),
  'write'
);
