// Clean Factory Environments API contracts. /templates and persisted records retain legacy fields.
import { z } from 'zod';

import { ComputerResourcesRequestSchema } from '@factory/droid-sdk-core/computers';
import {
  SandboxEnvironmentSetupScriptSchema,
  repositoryScriptBudgetError,
  SandboxEnvironmentNameSchema,
  SandboxEnvironmentRepositorySchema,
  SandboxEnvironmentStatusReadSchema,
  SandboxEnvironmentBuildStatusReadSchema,
  SandboxEnvironmentBuildSummaryFieldsSchema,
  withholdBuildExcerpt,
} from '@factory/droid-sdk-core/environments';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { SingleDocumentIdSchema } from '../../../shared/schemas';
import {
  SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_REPOSITORY_LIMIT,
} from './constants';
import {
  SandboxEnvironmentBuildStatus,
  SandboxEnvironmentScope,
  SandboxEnvironmentStatus,
} from './enums';

export {
  SandboxEnvironmentSetupScriptSchema,
  SandboxEnvironmentNameSchema,
  SandboxEnvironmentRepositorySchema,
  SandboxEnvironmentBuildSummaryFieldsSchema,
  SandboxEnvironmentBuildSummarySchema,
  SandboxEnvironmentSourceOptionFieldsSchema,
  SandboxEnvironmentSourceProviderSummaryFieldsSchema,
  SandboxEnvironmentSourceProviderSummarySchema,
  SandboxEnvironmentSourceProviderOptionSchema,
  SandboxEnvironmentSourceSchema,
  ListSandboxEnvironmentSourcesResponseSchema,
  SandboxEnvironmentResponseFieldsSchema,
  SandboxEnvironmentSchema,
  ListSandboxEnvironmentsResponseWriteSchema,
  ListSandboxEnvironmentsResponseSchema,
} from '@factory/droid-sdk-core/environments';

/** Shared fail-closed diagnostic redaction invariant for clean and legacy responses. */
function rejectWithheldBuildExcerpt(
  build: { excerpt?: string; withheld: boolean },
  context: z.RefinementCtx
): void {
  if (build.withheld && build.excerpt !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['excerpt'],
      message: 'Withheld build output must not include an excerpt.',
    });
  }
}

/** Shared default-scope invariant; the compatibility boundary supplies its error text. */
function rejectNonOrganizationSandboxEnvironmentDefault(
  request: {
    scope: SandboxEnvironmentScope;
    makeOrganizationDefault?: boolean;
  },
  context: z.RefinementCtx,
  options: { message: string }
): void {
  if (
    request.makeOrganizationDefault === true &&
    request.scope !== SandboxEnvironmentScope.Organization
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['makeOrganizationDefault'],
      message: options.message,
    });
  }
}

/** Shared failure invariant; legacy responses retain their original error text. */
function rejectFailedSandboxEnvironmentWithoutReason(
  environment: { status: SandboxEnvironmentStatus; failureReason?: string },
  context: z.RefinementCtx,
  options: { message: string }
): void {
  if (
    environment.status === SandboxEnvironmentStatus.Failed &&
    environment.failureReason === undefined
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['failureReason'],
      message: options.message,
    });
  }
}

/** Shared diagnostic redaction invariant; compatibility schemas reuse its issue details. */
export const SandboxEnvironmentBuildExcerptConstraintSchema = z
  .object({ excerpt: z.string().optional(), withheld: z.boolean() })
  .superRefine(rejectWithheldBuildExcerpt);

/** Shared default-scope invariant; compatibility schemas replace only its error text. */
export const SandboxEnvironmentDefaultScopeConstraintSchema = z
  .object({
    scope: z.nativeEnum(SandboxEnvironmentScope),
    makeOrganizationDefault: z.boolean().optional(),
  })
  .superRefine((request, context) => {
    rejectNonOrganizationSandboxEnvironmentDefault(request, context, {
      message:
        'Only an organization sandbox environment can become the organization default.',
    });
  });

/** Shared failure-reason invariant; compatibility schemas replace only its error text. */
export const SandboxEnvironmentFailureReasonConstraintSchema = z
  .object({
    status: z.nativeEnum(SandboxEnvironmentStatus),
    failureReason: z.string().optional(),
  })
  .superRefine((environment, context) => {
    rejectFailedSandboxEnvironmentWithoutReason(environment, context, {
      message: 'A failed sandbox environment requires a failure reason.',
    });
  });

/** Reject known selectors from another target variant, not unrelated future keys. */
export const SandboxEnvironmentTargetSelectorConstraintSchema = z
  .object({ kind: z.string() })
  .passthrough()
  .superRefine((target, context) => {
    const allowed =
      target.kind === 'environment'
        ? ['environmentId']
        : target.kind === 'template' || target.kind === 'execution-template'
          ? ['templateId']
          : target.kind === 'computer'
            ? ['computerId', 'sourceComputerId']
            : target.kind === 'session'
              ? ['sessionId']
              : [];
    const selectors = [
      'environmentId',
      'templateId',
      'executionTemplateId',
      'computerId',
      'sourceComputerId',
      'sessionId',
    ].filter((selector) => selector in target);
    for (const selector of selectors) {
      if (!allowed.includes(selector) || selectors.length > 1) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [selector],
          message: 'The selector does not match the target kind.',
        });
      }
    }
  });

/** Conflict-only validation for already-validated canonical and released ID aliases. */
export const SandboxEnvironmentSelectorAliasConstraintSchema = z
  .object({
    canonical: z.string().nullable().optional(),
    legacy: z.string().nullable().optional(),
    canonicalField: z
      .enum(['environmentId', 'sharedEnvironmentId'])
      .default('environmentId'),
    legacyField: z
      .enum(['executionTemplateId', 'templateId', 'sharedExecutionTemplateId'])
      .default('executionTemplateId'),
  })
  .superRefine(
    ({ canonical, legacy, canonicalField, legacyField }, context) => {
      if (
        canonical !== undefined &&
        legacy !== undefined &&
        canonical !== legacy
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [canonicalField],
          message: `${canonicalField} conflicts with ${legacyField}.`,
        });
      }
    }
  );

/** Route identity for a Factory Environment; distinct from a provider source ID. */
export const SandboxEnvironmentIdSchema = z
  .object({
    environmentId: SingleDocumentIdSchema.describe(
      'Factory Environment ID. Must not contain "/" and must not be "." or "..".'
    ),
  })
  .strip();

/** Immutable build identity within a Factory Environment route. */
export const SandboxEnvironmentBuildParamsSchema =
  SandboxEnvironmentIdSchema.extend({
    buildId: z.string().min(1),
  }).strip();

// Count and combined-size limits belong to writes, not response or persisted reads.
function repositoryListForWrite({ allowClear }: { allowClear: boolean }) {
  return z
    .array(
      SandboxEnvironmentRepositorySchema.extend({
        check: SandboxEnvironmentRepositorySchema.shape.check
          .nullable()
          .refine(
            (value) => allowClear || value == null || !!value.trim(),
            'Supply a nonblank repository check or omit it when creating an Environment.'
          )
          .transform((value) => (value === null ? '' : value)),
      })
        .passthrough()
        .transform(({ url, script, check }) => ({
          url,
          script,
          ...(check !== undefined && { check }),
        }))
    )
    .max(SANDBOX_ENVIRONMENT_REPOSITORY_LIMIT);
}

/** Combined UTF-8 repository script budget for writes, never persisted or response reads. */
export const SandboxEnvironmentRepositoryScriptsConstraintSchema = z
  .object({
    repositories: z
      .array(z.object({ script: z.string(), check: z.string().nullish() }))
      .optional(),
  })
  .superRefine((request, context) => {
    if (request.repositories === undefined) return;
    const message = repositoryScriptBudgetError(request.repositories);
    if (message) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repositories'],
        message,
      });
    }
  });

function rejectOversizedRepositoryScripts(
  request: { repositories?: readonly { script: string }[] },
  context: z.RefinementCtx
): void {
  const result =
    SandboxEnvironmentRepositoryScriptsConstraintSchema.safeParse(request);
  if (result.success) return;
  for (const issue of result.error.issues) context.addIssue(issue);
}

/** Desired Environment definition; omitted sourceId uses the managed default source. */
export const SandboxEnvironmentDefinitionSchema = z
  .object({
    name: SandboxEnvironmentNameSchema,
    scope: z
      .nativeEnum(SandboxEnvironmentScope)
      .default(SandboxEnvironmentScope.User),
    repositories: repositoryListForWrite({ allowClear: false }),
    setupScript: SandboxEnvironmentSetupScriptSchema.optional(),
    sourceId: z.string().min(1).optional(),
    defaultComputerResources:
      ComputerResourcesRequestSchema.optional().describe(
        'Size new computers from this environment get when the launch does not choose one.'
      ),
  })
  .strip();

/** New environments accept sourceId only; legacy source selectors belong to /templates. */
function rejectLegacySandboxEnvironmentSourceSelectors(
  request: Record<string, unknown>,
  context: z.RefinementCtx
): void {
  for (const key of ['environmentId', 'baseTemplateId', 'templateId']) {
    if (key in request) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: 'Use sourceId instead of legacy source selectors.',
      });
    }
  }
}

const CreateSandboxEnvironmentFieldsSchema =
  SandboxEnvironmentDefinitionSchema.extend({
    makeOrganizationDefault: z.boolean().optional(),
  });

export const CreateSandboxEnvironmentRequestSchema =
  CreateSandboxEnvironmentFieldsSchema.passthrough()
    .superRefine((request, context) => {
      rejectLegacySandboxEnvironmentSourceSelectors(request, context);
      rejectOversizedRepositoryScripts(request, context);
      rejectNonOrganizationSandboxEnvironmentDefault(request, context, {
        message:
          'Only an organization sandbox environment can become the organization default.',
      });
    })
    .pipe(CreateSandboxEnvironmentFieldsSchema);

/** Shared update fields; compatibility contracts replace sourceId at their boundary. */
export const SandboxEnvironmentUpdateFieldsSchema = z
  .object({
    name: SandboxEnvironmentNameSchema.optional(),
    repositories: repositoryListForWrite({ allowClear: true }).optional(),
    setupScript: SandboxEnvironmentSetupScriptSchema.nullable().optional(),
    sourceId: z.string().min(1).optional(),
    defaultComputerResources: ComputerResourcesRequestSchema.nullable()
      .optional()
      .describe('Default size for new computers; null removes it.'),
  })
  .strip();

/** Partial definition update; null removes the setup script. */
export const UpdateSandboxEnvironmentRequestSchema =
  SandboxEnvironmentUpdateFieldsSchema.passthrough()
    .refine(
      ({
        name,
        repositories,
        setupScript,
        sourceId,
        defaultComputerResources,
      }) =>
        name !== undefined ||
        repositories !== undefined ||
        setupScript !== undefined ||
        sourceId !== undefined ||
        defaultComputerResources !== undefined,
      { message: 'At least one sandbox environment field must be provided.' }
    )
    .superRefine(rejectLegacySandboxEnvironmentSourceSelectors)
    .superRefine(rejectOversizedRepositoryScripts)
    .pipe(SandboxEnvironmentUpdateFieldsSchema);
/** Selects an existing Factory Environment as the organization default. */
export const SetDefaultSandboxEnvironmentRequestSchema = z
  .object({
    environmentId: z.string().min(1),
  })
  .strip();

/** Optional effective service-account owner context for listing. */
export const ListSandboxEnvironmentsQuerySchema = z
  .object({
    serviceAccountId: z.string().min(1).optional(),
  })
  .strip();

const SandboxEnvironmentBuildStatusesQueryFieldsSchema =
  ListSandboxEnvironmentsQuerySchema.extend({
    environmentIds: z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1).max(100)])
      .transform((environmentIds) =>
        typeof environmentIds === 'string' ? [environmentIds] : environmentIds
      ),
  });

/** Polling uses Environment identities, never legacy templateIds; unrelated future fields are stripped. */
export const ListSandboxEnvironmentBuildStatusesQuerySchema =
  SandboxEnvironmentBuildStatusesQueryFieldsSchema.passthrough()
    .refine((query) => !('templateIds' in query), {
      path: ['templateIds'],
      message: 'Use environmentIds instead of legacy templateIds.',
    })
    .pipe(SandboxEnvironmentBuildStatusesQueryFieldsSchema);

/** Sanitized diagnostics for the current Environment lifecycle state. */
export const SandboxEnvironmentBuildDiagnosticsFieldsSchema = z
  .object({
    buildId: z.string().min(1),
    status: z.nativeEnum(SandboxEnvironmentStatus),
    excerpt: z.string().optional(),
    truncated: z.boolean(),
    withheld: z.boolean(),
  })
  .strict();

export const SandboxEnvironmentBuildDiagnosticsSchema =
  SandboxEnvironmentBuildDiagnosticsFieldsSchema.extend({
    buildId: z.string(),
    status: SandboxEnvironmentStatusReadSchema,
  })
    .strip()
    .transform(withholdBuildExcerpt);

/** Flat bounded fields retained by the legacy /templates polling contract. */
export const SandboxEnvironmentBuildStatusPollFieldsSchema = z
  .object({
    environmentId: z.string().min(1),
    buildId: z.string().min(1),
    status: z.nativeEnum(SandboxEnvironmentBuildStatus),
    excerpt: z
      .string()
      .max(SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH)
      .optional(),
    truncated: z.boolean(),
    withheld: z.boolean(),
  })
  .strict();

/** Lifecycle of one polled Environment and its latest build. */
export const SandboxEnvironmentBuildStatusPollResponseWriteSchema = wireRole(
  z.object({
    environmentId: z.string().min(1),
    environmentStatus: z.nativeEnum(SandboxEnvironmentStatus),
    latestBuild: SandboxEnvironmentBuildSummaryFieldsSchema.pick({
      id: true,
      status: true,
      excerpt: true,
      truncated: true,
      withheld: true,
    }),
  }),
  'write'
);

export const SandboxEnvironmentBuildStatusPollSchema =
  SandboxEnvironmentBuildStatusPollResponseWriteSchema.extend({
    environmentId: z.string(),
    environmentStatus: SandboxEnvironmentStatusReadSchema,
    latestBuild: z
      .object({
        id: z.string(),
        status: SandboxEnvironmentBuildStatusReadSchema,
        excerpt: z.string().optional(),
        truncated: z.boolean(),
        withheld: z.boolean(),
      })
      .transform(withholdBuildExcerpt),
  });

export const SandboxEnvironmentMutationResponseSchema = z.object({
  id: z.string(),
  buildId: z.string().optional(),
});

export const SetDefaultSandboxEnvironmentResponseSchema = z.object({
  defaultEnvironmentId: z.string(),
});

/** Current builds requested by the polling query. */
export const ListSandboxEnvironmentBuildStatusesResponseWriteSchema = wireRole(
  z.object({
    builds: z.array(SandboxEnvironmentBuildStatusPollResponseWriteSchema),
  }),
  'write'
);

export const ListSandboxEnvironmentBuildStatusesResponseSchema = z.object({
  builds: z.array(SandboxEnvironmentBuildStatusPollSchema),
});
