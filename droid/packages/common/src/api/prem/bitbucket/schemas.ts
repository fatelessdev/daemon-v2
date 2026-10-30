import { z } from 'zod';

import { FACTORY_DESKTOP_PROTOCOLS } from '../../../environment/constants';
import { FactoryEnv } from '../../../environment/enums';
import { IntegrationType } from '../../../integrations/enums';

/** Bitbucket integrations served by customer-hosted Factory Private. */
export const PremBitbucketIntegrationSchema = z.enum([
  IntegrationType.BITBUCKET,
  IntegrationType.BITBUCKET_DC,
]);

/** Origin of the Factory Desktop deep link the OAuth callback page links back to. */
export const PremBitbucketDesktopOriginSchema = z.enum([
  `${FACTORY_DESKTOP_PROTOCOLS[FactoryEnv.Production]}://`,
  `${FACTORY_DESKTOP_PROTOCOLS[FactoryEnv.Development]}://`,
] as const);

export const PremBitbucketMutationResponseSchema = z.object({
  success: z.boolean(),
});

/**
 * Saving the same domain and client ID updates the secret and keeps the grant
 * and repository selections. Changing a connected application requires a
 * disconnect first; otherwise setup returns 409.
 */
export const PremBitbucketSetupRequestSchema = z.object({
  domain: z.string().min(1).max(2048),
  clientId: z.string().trim().min(1).max(4096),
  clientSecret: z.string().min(1).max(16384),
});

/** Starts OAuth; the callback page links back to `origin`. */
export const PremBitbucketAuthorizeRequestSchema = z.object({
  origin: PremBitbucketDesktopOriginSchema,
});

export const PremBitbucketAuthorizeResponseSchema = z.object({
  providerUrl: z.string(),
});

/**
 * Finishes a Bitbucket connection with the sealed
 * ticket the OAuth callback page hands to the desktop app. Only the user who
 * started the authorization can redeem it.
 */
export const PremBitbucketCompleteRequestSchema = z.object({
  ticket: z.string().min(1).max(8192),
});

/**
 * A discovered repository. `defaultBranch` is `main` when Bitbucket reports
 * none, matching the hosted backend.
 */
export const PremBitbucketRepositorySchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  organizationName: z.string(),
  url: z.string(),
  defaultBranch: z.string(),
  enabled: z.boolean(),
});

/**
 * Repository mirror. `generation` identifies the connection revision that
 * selection writes must target.
 */
export const PremBitbucketRepositoriesResponseSchema = z
  .object({
    generation: z.string(),
    repositories: z.array(
      PremBitbucketRepositorySchema.optional().catch(undefined)
    ),
  })
  .transform(({ generation, repositories }) => ({
    generation,
    repositories: repositories.filter((value) => value !== undefined),
  }));

/**
 * Enables or disables one repository, or every repository when
 * `repositoryId` is omitted. A stale `generation` is rejected with 409.
 */
export const PremBitbucketSelectionRequestSchema = z.object({
  generation: z.string().min(1),
  repositoryId: z.string().min(1).optional(),
  enabled: z.boolean(),
});

/**
 * Whether tokens are stored; `details` lists the workspaces/projects.
 * A saved connection whose grant Bitbucket rejected reports `status: false`
 * with its `details` and a user-facing `reconnectReason`.
 */
export const PremBitbucketStatusResponseSchema = z.object({
  status: z.boolean(),
  details: z.object({ groups: z.array(z.string()) }).optional(),
  reconnectReason: z.string().optional(),
});

/**
 * The caller's own Bitbucket Cloud connection. `details` carries the account
 * identity Bitbucket reported when the user connected.
 */
export const PremBitbucketPersonalStatusResponseSchema = z.object({
  status: z.boolean(),
  details: z
    .object({
      username: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
});
