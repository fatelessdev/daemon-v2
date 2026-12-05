import { z } from 'zod';

import { ComputerResourcesSchema } from '../computers/schemas';
import { wireRole } from '../protocol/shared';
import {
  SANDBOX_ENVIRONMENT_NAME_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_NAME_REGEX,
  SANDBOX_ENVIRONMENT_NAME_REGEX_HUMAN_MESSAGE,
  SANDBOX_ENVIRONMENT_SETUP_SCRIPT_MAX_LENGTH,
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
    check: z
      .string()
      .max(SANDBOX_ENVIRONMENT_SETUP_SCRIPT_MAX_LENGTH)
      .refine(
        (value) => !value.includes('\0') && !value.includes('\r'),
        'Use LF line endings for the repository check.'
      )
      .optional(),
  })
  .strict();

const SandboxEnvironmentBuildRepositoryRevisionSchema = z
  .object({
    url: z.string().url(),
    name: z.string().min(1),
    defaultBranch: z.string().min(1),
    commitSha: z.string().min(1),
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
  check: z.string().optional(),
});
const SandboxEnvironmentRepositoriesReadSchema = z.array(
  SandboxEnvironmentRepositoryReadSchema
);

/**
 * Sanitized build provenance and lifecycle metadata exposed to callers.
 * Response shapes carry no write limits, so a raised limit never breaks a
 * client that compiled them in.
 */
export const SandboxEnvironmentBuildSummaryFieldsSchema = z
  .object({
    id: z.string().min(1),
    status: z.nativeEnum(SandboxEnvironmentBuildStatus),
    trigger: z.nativeEnum(SandboxEnvironmentBuildTrigger),
    repositories: z
      .array(SandboxEnvironmentBuildRepositoryRevisionSchema)
      .optional(),
    failureReason: z.string().optional(),
    failureCategory: z
      .nativeEnum(SandboxEnvironmentBuildFailureCategory)
      .optional(),
    excerpt: z.string().optional(),
    truncated: z.boolean(),
    withheld: z.boolean(),
    createdAt: z
      .number()
      .int()
      .nonnegative()
      .describe('Unix timestamp, in milliseconds, when the build was created.'),
    startedAt: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Unix timestamp, in milliseconds, when the build started.'),
    finishedAt: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Unix timestamp, in milliseconds, when the build finished.'),
    promotedAt: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Unix timestamp, in milliseconds, when the build became the one launches use.'
      ),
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
    failureCategory: z
      .nativeEnum(SandboxEnvironmentBuildFailureCategory)
      .optional()
      .catch(undefined),
    createdAt: z.number(),
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
    promotedAt: z.number().optional(),
  })
    .strip()
    .transform(withholdBuildExcerpt);

/** One computer size an Environment's launches admit, labeled by the server. */
export const OfferedComputerSizeSchema = z.object({
  preset: z.string().min(1),
  label: z.string().min(1),
  cpuMillis: z.number().int().positive(),
  memoryMiB: z.number().int().positive(),
  isDefault: z.boolean(),
});

/** Catalog option within a provider; its ID is a source ID, not an environment ID. */
export const SandboxEnvironmentSourceOptionFieldsSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(100),
    supportsRepositories: z.boolean(),
    supportsSetupScripts: z.boolean(),
    /** Provider kind for capability-specific UI; absent on older hosts. */
    providerType: z.string().optional(),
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
    sources: z.array(
      SandboxEnvironmentSourceOptionSchema.extend({
        /**
         * Sizes a new environment on this source may default to, as a launch
         * would admit them for the caller; absent when the source offers none.
         */
        computerSizes: z
          .array(OfferedComputerSizeSchema.strip())
          .optional()
          .catch(undefined),
      })
    ),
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

const SandboxEnvironmentRepositoryResponseFieldsSchema = z.object({
  url: z.string().url(),
  script: z.string(),
  check: z.string().optional(),
});

/** Clean caller-visible Environment state; contains no legacy template or provider-input keys. */
export const SandboxEnvironmentResponseFieldsSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    scope: z.nativeEnum(SandboxEnvironmentScope),
    repositories: z.array(SandboxEnvironmentRepositoryResponseFieldsSchema),
    /**
     * Immutable repository definition from the build currently authorized for
     * launches. This can differ from `repositories` while a replacement build
     * is pending or after it fails.
     */
    activeRepositories: z
      .array(SandboxEnvironmentRepositoryResponseFieldsSchema)
      .optional(),
    setupScript: z.string().optional(),
    defaultComputerResources: ComputerResourcesSchema.optional().describe(
      'Size new computers from this environment get when the launch does not choose one.'
    ),
    /** Mutable provider source selected for the desired definition. */
    source: SandboxEnvironmentSourceSchema,
    /**
     * Immutable source from the build currently authorized for launches.
     * This can differ from `source` while a replacement build is pending
     * or after it fails.
     */
    activeSource: SandboxEnvironmentSourceSchema.optional(),
    /** Repository paths frozen into the launch-authorized build, not the candidate. */
    activeRepositoryCheckouts: z
      .array(z.object({ repoUrl: z.string(), path: z.string() }))
      .optional(),
    status: z.nativeEnum(SandboxEnvironmentStatus),
    isDefault: z.boolean().optional(),
    /**
     * Computer sizes a launch from this environment admits right now, smallest
     * first. Absent where the server cannot launch sized computers.
     */
    computerSizes: z.array(OfferedComputerSizeSchema).optional(),
    latestBuild: SandboxEnvironmentBuildSummaryFieldsSchema.optional(),
    lastSuccessfulBuildAt: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Unix timestamp, in milliseconds, when the last successful build finished.'
      ),
    failureReason: z.string().optional(),
    createdAt: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Unix timestamp, in milliseconds, when the environment was created.'
      ),
    updatedAt: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Unix timestamp, in milliseconds, when the environment last changed.'
      ),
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
    status: SandboxEnvironmentStatusReadSchema,
    computerSizes: z
      .array(OfferedComputerSizeSchema.strip())
      .optional()
      .catch(undefined),
    latestBuild: SandboxEnvironmentBuildSummarySchema.optional(),
    lastSuccessfulBuildAt: z.number().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  }).strip();

/** Visible environments with the optional organization default identity. */
export const ListSandboxEnvironmentsResponseWriteSchema = wireRole(
  z.object({
    environments: z.array(SandboxEnvironmentResponseFieldsSchema),
    defaultEnvironmentId: z.string().min(1).optional(),
    /**
     * Organization environments omitted because the caller cannot access every
     * repository in them. Only a count is exposed so hidden repository names
     * never reach the caller.
     */
    hiddenOrganizationEnvironmentCount: z.number().int().positive().optional(),
  }),
  'write'
);

export const ListSandboxEnvironmentsResponseSchema =
  ListSandboxEnvironmentsResponseWriteSchema.extend({
    environments: z.array(SandboxEnvironmentSchema),
    defaultEnvironmentId: z.string().optional(),
    hiddenOrganizationEnvironmentCount: z.number().optional().catch(undefined),
  });
