import { z } from 'zod';

import {
  SANDBOX_ENVIRONMENT_NAME_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_NAME_REGEX,
  SANDBOX_ENVIRONMENT_NAME_REGEX_HUMAN_MESSAGE,
  SANDBOX_ENVIRONMENT_SETUP_SCRIPT_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_FAILURE_REASON_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH,
} from './constants';
import {
  SandboxEnvironmentScope,
  SandboxEnvironmentStatus,
  SandboxEnvironmentBuildStatus,
  SandboxEnvironmentBuildTrigger,
  SandboxEnvironmentBuildFailureCategory,
} from './enums';

/** Naming validator shared by clean APIs, /templates and legacy persistence. */
export const SandboxEnvironmentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(SANDBOX_ENVIRONMENT_NAME_MAX_LENGTH)
  .regex(
    SANDBOX_ENVIRONMENT_NAME_REGEX,
    SANDBOX_ENVIRONMENT_NAME_REGEX_HUMAN_MESSAGE
  );

const SandboxEnvironmentRepositoryUrlSchema = z
  .string()
  .url()
  .max(2_048)
  .refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const parsed = new URL(value);
      return (
        parsed.protocol === 'https:' &&
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.search === '' &&
        parsed.hash === ''
      );
    },
    {
      message:
        'Repository URL must use HTTPS and must not contain credentials.',
    }
  );

/** Credential-free HTTPS repository and its bounded setup script. */
export const SandboxEnvironmentRepositorySchema = z
  .object({
    url: SandboxEnvironmentRepositoryUrlSchema,
    script: z.string().max(SANDBOX_ENVIRONMENT_SETUP_SCRIPT_MAX_LENGTH),
  })
  .strict();

const SandboxEnvironmentBuildRepositoryRevisionSchema = z
  .object({
    url: SandboxEnvironmentRepositoryUrlSchema,
    name: z.string().min(1),
    defaultBranch: z.string().min(1),
    commitSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  })
  .strict();

/** Unknown lifecycle states are conservatively displayed as failed, never launch-ready. */
export const SandboxEnvironmentStatusReadSchema = z
  .nativeEnum(SandboxEnvironmentStatus)
  .catch(SandboxEnvironmentStatus.Failed);
export const SandboxEnvironmentBuildStatusReadSchema = z
  .nativeEnum(SandboxEnvironmentBuildStatus)
  .catch(SandboxEnvironmentBuildStatus.Failed);
/** Unknown ownership scopes are displayed without organization-wide privileges. */
const SandboxEnvironmentScopeReadSchema = z
  .nativeEnum(SandboxEnvironmentScope)
  .catch(SandboxEnvironmentScope.User);
/** Readers withhold unsafe excerpts even if a newer producer includes one. */
export function withholdBuildExcerpt<
  T extends { excerpt?: string; withheld: boolean },
>(build: T): T {
  if (!build.withheld) return build;
  const safe = { ...build };
  delete safe.excerpt;
  return safe;
}
const SandboxEnvironmentRepositoryReadSchema = z.object({
  url: z.string(),
  script: z.string(),
});
const SandboxEnvironmentRepositoriesReadSchema = z.array(
  SandboxEnvironmentRepositoryReadSchema
);

/** Sanitized build provenance and lifecycle metadata exposed to callers. */
export const SandboxEnvironmentBuildSummaryFieldsSchema = z
  .object({
    id: z.string().min(1),
    status: z.nativeEnum(SandboxEnvironmentBuildStatus),
    trigger: z.nativeEnum(SandboxEnvironmentBuildTrigger),
    repositories: z
      .array(SandboxEnvironmentBuildRepositoryRevisionSchema)
      .optional(),
    failureReason: z
      .string()
      .max(SANDBOX_ENVIRONMENT_FAILURE_REASON_MAX_LENGTH)
      .optional(),
    failureCategory: z
      .nativeEnum(SandboxEnvironmentBuildFailureCategory)
      .optional(),
    excerpt: z
      .string()
      .max(SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH)
      .optional(),
    truncated: z.boolean(),
    withheld: z.boolean(),
    createdAt: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative().optional(),
    finishedAt: z.number().int().nonnegative().optional(),
    promotedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

/** Tolerant caller read; legacy responses retain the bounded fields above. */
export const SandboxEnvironmentBuildSummarySchema =
  SandboxEnvironmentBuildSummaryFieldsSchema.extend({
    id: z.string(),
    status: SandboxEnvironmentBuildStatusReadSchema,
    trigger: z
      .nativeEnum(SandboxEnvironmentBuildTrigger)
      .optional()
      .catch(undefined),
    repositories: z
      .array(
        z.object({
          url: z.string(),
          name: z.string(),
          defaultBranch: z.string(),
          commitSha: z.string(),
        })
      )
      .optional(),
    failureReason: z.string().optional(),
    failureCategory: z
      .nativeEnum(SandboxEnvironmentBuildFailureCategory)
      .optional()
      .catch(undefined),
    excerpt: z.string().optional(),
    createdAt: z.number(),
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
    promotedAt: z.number().optional(),
  })
    .strip()
    .transform(withholdBuildExcerpt);

/** Catalog option within a provider; its ID is a source ID, not an environment ID. */
export const SandboxEnvironmentSourceOptionFieldsSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(100),
    supportsRepositories: z.boolean(),
    supportsSetupScripts: z.boolean(),
  })
  .strict();

/** Version-skew tolerant source metadata. */
export const SandboxEnvironmentSourceOptionSchema =
  SandboxEnvironmentSourceOptionFieldsSchema.extend({
    id: z.string(),
    name: z.string(),
  }).strip();

/** Provider identity used by selected sources and unavailable-provider metadata. */
export const SandboxEnvironmentSourceProviderSummaryFieldsSchema = z
  .object({ id: z.string().min(1), name: z.string().min(1).max(100) })
  .strict();

export const SandboxEnvironmentSourceProviderSummarySchema =
  SandboxEnvironmentSourceProviderSummaryFieldsSchema.extend({
    id: z.string(),
    name: z.string(),
  }).strip();

/** Source catalog grouped by provider, preserving opaque provider and source IDs. */
export const SandboxEnvironmentSourceProviderOptionSchema =
  SandboxEnvironmentSourceProviderSummarySchema.extend({
    sources: z.array(SandboxEnvironmentSourceOptionSchema),
  }).strip();

/** Selected source metadata, flattened to avoid source.source nesting. */
export const SandboxEnvironmentSourceSchema =
  SandboxEnvironmentSourceOptionSchema.extend({
    provider: SandboxEnvironmentSourceProviderSummarySchema,
    unavailable: z.literal(true).optional().catch(undefined),
  }).strip();

/** Provider-grouped source catalog for /api/v0/environments. */
export const ListSandboxEnvironmentSourcesResponseSchema = z.object({
  providers: z.array(SandboxEnvironmentSourceProviderOptionSchema),
  unavailableProviders: z.array(SandboxEnvironmentSourceProviderSummarySchema),
});
/** Shared script-length validator; optionality is chosen by the API or storage boundary. */
export const SandboxEnvironmentSetupScriptSchema = z
  .string()
  .max(SANDBOX_ENVIRONMENT_SETUP_SCRIPT_MAX_LENGTH);

const SandboxEnvironmentRepositoriesSchema = z.array(
  SandboxEnvironmentRepositorySchema
);

/** Clean caller-visible Environment state; contains no legacy template or provider-input keys. */
export const SandboxEnvironmentResponseFieldsSchema = z
  .object({
    id: z.string().min(1),
    name: SandboxEnvironmentNameSchema,
    scope: z.nativeEnum(SandboxEnvironmentScope),
    repositories: SandboxEnvironmentRepositoriesSchema,
    /**
     * Immutable repository definition from the build currently authorized for
     * launches. This can differ from `repositories` while a replacement build
     * is pending or after it fails.
     */
    activeRepositories: SandboxEnvironmentRepositoriesSchema.optional(),
    setupScript: SandboxEnvironmentSetupScriptSchema.optional(),
    /** Mutable provider source selected for the desired definition. */
    source: SandboxEnvironmentSourceSchema,
    /**
     * Immutable source from the build currently authorized for launches.
     * This can differ from `source` while a replacement build is pending
     * or after it fails.
     */
    activeSource: SandboxEnvironmentSourceSchema.optional(),
    status: z.nativeEnum(SandboxEnvironmentStatus),
    isDefault: z.boolean().optional(),
    latestBuild: SandboxEnvironmentBuildSummarySchema.optional(),
    lastSuccessfulBuildAt: z.number().int().nonnegative().optional(),
    failureReason: z
      .string()
      .max(SANDBOX_ENVIRONMENT_FAILURE_REASON_MAX_LENGTH)
      .optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

/** Clean response reads do not apply current write policy or reject extensions. */
export const SandboxEnvironmentSchema =
  SandboxEnvironmentResponseFieldsSchema.extend({
    id: z.string(),
    name: z.string(),
    scope: SandboxEnvironmentScopeReadSchema,
    repositories: SandboxEnvironmentRepositoriesReadSchema,
    activeRepositories: SandboxEnvironmentRepositoriesReadSchema.optional(),
    setupScript: z.string().optional(),
    status: SandboxEnvironmentStatusReadSchema,
    lastSuccessfulBuildAt: z.number().optional(),
    failureReason: z.string().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  }).strip();

/** Visible environments with the optional organization default identity. */
export const ListSandboxEnvironmentsResponseSchema = z.object({
  environments: z.array(SandboxEnvironmentSchema),
  defaultEnvironmentId: z.string().optional(),
  /**
   * Organization environments omitted because the caller cannot access every
   * repository in them. Only a count is exposed so hidden repository names
   * never reach the caller.
   */
  hiddenOrganizationEnvironmentCount: z.number().optional().catch(undefined),
});
