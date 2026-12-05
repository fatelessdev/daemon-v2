import { z } from 'zod';

import { IntegrationType } from '../../../../integrations/enums';
import {
  ServiceAccountGitCredentialMetadataSchema,
  SetServiceAccountGitCredentialRequestSchema,
} from '../../../service-accounts/schemas';

const { shape: metadata } = ServiceAccountGitCredentialMetadataSchema;

/**
 * The Settings credential metadata with public descriptions and epoch-ms
 * timestamps (the v0 serializer converts Firestore Timestamps).
 */
const ServiceAccountGitCredentialV0Schema =
  ServiceAccountGitCredentialMetadataSchema.extend({
    integration: metadata.integration.describe(
      'Git provider the token is for, such as `gitlab` or `gitlab-sh`. More values may be added; treat a value you do not know as unknown.'
    ),
    host: metadata.host.describe('Host the token authenticates against.'),
    username: metadata.username.describe(
      'Provider username the token resolved to when it was saved.'
    ),
    gitlabUsername: metadata.gitlabUsername.describe(
      'Earlier name for `username` on GitLab credentials.'
    ),
    commitAuthorName: metadata.commitAuthorName.describe(
      'Commit author name pinned for this credential.'
    ),
    commitAuthorEmail: metadata.commitAuthorEmail.describe(
      'Commit author email pinned for this credential.'
    ),
    tokenOwnerEmail: metadata.tokenOwnerEmail.describe(
      'Commit email of the account the token authenticates as, read from the provider when the token was saved. Used when no email is pinned.'
    ),
    createdAt: z
      .number()
      .optional()
      .describe(
        'When the credential was first saved, in milliseconds since the Unix epoch.'
      ),
    updatedAt: z
      .number()
      .optional()
      .describe(
        'When the credential was last changed, in milliseconds since the Unix epoch.'
      ),
  });

/**
 * The Settings request body with public descriptions. The published spec
 * leaves out Bitbucket and Azure DevOps while they are staged
 * (`STAGED_OPENAPI_ENUM_VALUES`), and GitHub while
 * `service_account_github_token` rolls out; the route refuses each while its
 * gate is off. GitHub is excluded here because staging `github` would also
 * strip it from every launched schema that names it.
 */
export const SetServiceAccountGitCredentialV0RequestSchema =
  SetServiceAccountGitCredentialRequestSchema.extend({
    integration: SetServiceAccountGitCredentialRequestSchema.shape.integration
      .exclude([IntegrationType.GITHUB])
      .describe('Git provider the token is for.'),
  });

export const ServiceAccountGitCredentialListV0ResponseSchema = z.object({
  gitCredentials: z.array(ServiceAccountGitCredentialV0Schema),
  supportedIntegrations: z
    .array(z.string())
    .describe(
      'Git providers that accept a service account credential. More values may be added.'
    ),
  gitlabSelfHostedHost: z
    .string()
    .optional()
    .describe(
      "Host of the organization's self-hosted GitLab, when that integration is connected."
    ),
});

export const ServiceAccountGitCredentialV0ResponseSchema = z.object({
  gitCredential: ServiceAccountGitCredentialV0Schema,
});

export const RevokedServiceAccountGitCredentialV0ResponseSchema = z.object({
  integration: z
    .string()
    .describe('Git provider whose credential was removed.'),
  deleted: z.boolean().describe('Always `true`.'),
});
