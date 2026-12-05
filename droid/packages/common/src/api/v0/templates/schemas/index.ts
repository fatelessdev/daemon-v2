// Legacy /templates wire contract. Do not rename its JSON keys or error text.
import { z } from 'zod';

import {
  SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_FAILURE_REASON_MAX_LENGTH,
  SANDBOX_ENVIRONMENT_REPOSITORY_LIMIT,
} from '../../environments/constants';
import { SandboxEnvironmentSourceKind } from '../../environments/enums';
import {
  SandboxEnvironmentBuildSummaryFieldsSchema,
  SandboxEnvironmentBuildDiagnosticsFieldsSchema,
  SandboxEnvironmentBuildStatusPollFieldsSchema,
  SandboxEnvironmentResponseFieldsSchema,
  SandboxEnvironmentSourceOptionFieldsSchema as SandboxEnvironmentSourceOptionSchema,
  SandboxEnvironmentSourceProviderSummaryFieldsSchema as SandboxEnvironmentSourceProviderSummarySchema,
  SandboxEnvironmentDefinitionSchema,
  SandboxEnvironmentNameSchema,
  SandboxEnvironmentRepositorySchema,
  SandboxEnvironmentSetupScriptSchema,
  SandboxEnvironmentUpdateFieldsSchema,
  SandboxEnvironmentRepositoryScriptsConstraintSchema,
  ListSandboxEnvironmentsQuerySchema,
  SandboxEnvironmentBuildExcerptConstraintSchema,
  SandboxEnvironmentDefaultScopeConstraintSchema,
  SandboxEnvironmentFailureReasonConstraintSchema,
} from '../../environments/schemas';

/** Reuses canonical invariants while preserving /templates issue paths and error text. */
function applySandboxEnvironmentConstraint(options: {
  constraint: z.ZodType<unknown>;
  value: unknown;
  context: z.RefinementCtx;
  message?: string;
}): void {
  const result = options.constraint.safeParse(options.value);
  if (result.success) return;
  for (const issue of result.error.issues) {
    options.context.addIssue({
      ...issue,
      ...(options.message !== undefined ? { message: options.message } : {}),
    });
  }
}

export const ExecutionTemplateIdSchema = z
  .object({
    templateId: z.string().min(1),
  })
  .strict();

export { SandboxEnvironmentRepositorySchema as ExecutionTemplateRepositorySchema } from '../../environments/schemas';

// The shared response shapes carry no write limits; this contract still
// enforces the ones it always did.
const ExecutionTemplateFailureReasonSchema = z
  .string()
  .max(SANDBOX_ENVIRONMENT_FAILURE_REASON_MAX_LENGTH);

const ExecutionTemplateBuildLimitsConstraintSchema = z.object({
  repositories: z
    .array(
      z.object({
        url: SandboxEnvironmentRepositorySchema.shape.url,
        commitSha: z.string().regex(/^[0-9a-f]{40,64}$/),
      })
    )
    .optional(),
  failureReason: ExecutionTemplateFailureReasonSchema.optional(),
  excerpt: z
    .string()
    .max(SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH)
    .optional(),
});

const ExecutionTemplateLimitsConstraintSchema = z.object({
  name: SandboxEnvironmentNameSchema,
  repositories: z.array(SandboxEnvironmentRepositorySchema),
  activeRepositories: z.array(SandboxEnvironmentRepositorySchema).optional(),
  setupScript: SandboxEnvironmentSetupScriptSchema.optional(),
  failureReason: ExecutionTemplateFailureReasonSchema.optional(),
});

export const ExecutionTemplateBuildSummarySchema =
  SandboxEnvironmentBuildSummaryFieldsSchema.superRefine((build, context) => {
    applySandboxEnvironmentConstraint({
      constraint: ExecutionTemplateBuildLimitsConstraintSchema,
      value: build,
      context,
    });
    applySandboxEnvironmentConstraint({
      constraint: SandboxEnvironmentBuildExcerptConstraintSchema,
      value: build,
      context,
    });
  });

export const BaseTemplateSchema = SandboxEnvironmentSourceOptionSchema.extend({
  kind: z.nativeEnum(SandboxEnvironmentSourceKind),
}).strict();

export const TemplateProviderOptionSchema =
  SandboxEnvironmentSourceProviderSummarySchema.extend({
    environments: z.array(SandboxEnvironmentSourceOptionSchema).min(1),
  }).strict();

const TemplateProviderSummarySchema =
  SandboxEnvironmentSourceProviderSummarySchema;

export const TemplateEnvironmentSelectionSchema = z
  .object({
    provider: TemplateProviderSummarySchema,
    environment: SandboxEnvironmentSourceOptionSchema,
    /**
     * The OpenCompute deployment or driver behind this selection no longer
     * exists, so new computers cannot launch from it. Omitted when available.
     * Sent only to the web and desktop apps: shipped CLIs parse this strict
     * object and would reject the whole response.
     */
    unavailable: z.literal(true).optional(),
  })
  .strict();

export const ListTemplateEnvironmentOptionsResponseSchema = z
  .object({
    providers: z.array(TemplateProviderOptionSchema),
    unavailableProviders: z.array(TemplateProviderSummarySchema),
  })
  .strict();

export const ListBaseTemplatesResponseSchema = z
  .object({
    templates: z.array(BaseTemplateSchema),
    unavailableBaseTemplateKinds: z.array(
      z.nativeEnum(SandboxEnvironmentSourceKind)
    ),
  })
  .strict();

export const ExecutionTemplateSchema =
  SandboxEnvironmentResponseFieldsSchema.omit({
    source: true,
    activeSource: true,
    activeRepositoryCheckouts: true,
    defaultComputerResources: true,
  })
    .extend({
      environment: TemplateEnvironmentSelectionSchema,
      activeEnvironment: TemplateEnvironmentSelectionSchema.optional(),
      baseTemplate: BaseTemplateSchema.describe('Deprecated. Use environment.'),
      activeBaseTemplate: BaseTemplateSchema.optional().describe(
        'Deprecated. Use activeEnvironment.'
      ),
      latestBuild: ExecutionTemplateBuildSummarySchema.optional(),
    })
    .strict()
    .superRefine((template, context) => {
      applySandboxEnvironmentConstraint({
        constraint: ExecutionTemplateLimitsConstraintSchema,
        value: template,
        context,
      });
      applySandboxEnvironmentConstraint({
        constraint: SandboxEnvironmentFailureReasonConstraintSchema,
        value: template,
        context,
        message: 'A failed execution template requires a failure reason.',
      });
    });

const ExecutionTemplateRepositoriesRequestSchema = z
  .array(SandboxEnvironmentRepositorySchema)
  .max(SANDBOX_ENVIRONMENT_REPOSITORY_LIMIT);

const ExecutionTemplateDefinitionSchema =
  SandboxEnvironmentDefinitionSchema.omit({ sourceId: true })
    .extend({
      repositories: ExecutionTemplateRepositoriesRequestSchema,
      environmentId: z.string().min(1).optional(),
      baseTemplateId: z
        .string()
        .min(1)
        .optional()
        .describe('Deprecated. Use environmentId.'),
    })
    .strict();

function rejectConflictingEnvironmentIds(
  request: {
    environmentId?: string;
    baseTemplateId?: string;
  },
  context: z.RefinementCtx
): void {
  if (
    request.environmentId !== undefined &&
    request.baseTemplateId !== undefined &&
    request.environmentId !== request.baseTemplateId
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['environmentId'],
      message:
        'Environment ID and legacy base template ID must select the same environment.',
    });
  }
}

export const CreateExecutionTemplateRequestSchema =
  ExecutionTemplateDefinitionSchema.extend({
    makeOrganizationDefault: z.boolean().optional(),
  }).superRefine((request, context) => {
    rejectConflictingEnvironmentIds(request, context);
    applySandboxEnvironmentConstraint({
      constraint: SandboxEnvironmentRepositoryScriptsConstraintSchema,
      value: request,
      context,
    });
    applySandboxEnvironmentConstraint({
      constraint: SandboxEnvironmentDefaultScopeConstraintSchema,
      value: request,
      context,
      message:
        'Only an organization execution template can become the organization default.',
    });
  });

export const UpdateExecutionTemplateRequestSchema =
  SandboxEnvironmentUpdateFieldsSchema.omit({ sourceId: true })
    .extend({
      repositories: ExecutionTemplateRepositoriesRequestSchema.optional(),
      environmentId: z.string().min(1).optional(),
      baseTemplateId: z
        .string()
        .min(1)
        .optional()
        .describe('Deprecated. Use environmentId.'),
    })
    .strict()
    .refine(
      ({ name, repositories, setupScript, environmentId, baseTemplateId }) =>
        name !== undefined ||
        repositories !== undefined ||
        setupScript !== undefined ||
        environmentId !== undefined ||
        baseTemplateId !== undefined,
      { message: 'At least one execution template field must be provided.' }
    )
    .superRefine((request, context) => {
      rejectConflictingEnvironmentIds(request, context);
      applySandboxEnvironmentConstraint({
        constraint: SandboxEnvironmentRepositoryScriptsConstraintSchema,
        value: request,
        context,
      });
    });

export const SetDefaultExecutionTemplateRequestSchema = z
  .object({
    templateId: z.string().min(1),
  })
  .strict();

export const ListExecutionTemplatesResponseSchema = z
  .object({
    templates: z.array(ExecutionTemplateSchema),
    defaultTemplateId: z.string().min(1).optional(),
  })
  .strict();

export const ListExecutionTemplatesQuerySchema =
  ListSandboxEnvironmentsQuerySchema.strict();

export const ListExecutionTemplateBuildStatusesQuerySchema =
  ListSandboxEnvironmentsQuerySchema.extend({
    templateIds: z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1).max(100)])
      .transform((templateIds) =>
        typeof templateIds === 'string' ? [templateIds] : templateIds
      ),
  }).strict();

export const ExecutionTemplateBuildDiagnosticsSchema =
  SandboxEnvironmentBuildDiagnosticsFieldsSchema.superRefine(
    (build, context) => {
      applySandboxEnvironmentConstraint({
        constraint: ExecutionTemplateBuildLimitsConstraintSchema,
        value: build,
        context,
      });
      applySandboxEnvironmentConstraint({
        constraint: SandboxEnvironmentBuildExcerptConstraintSchema,
        value: build,
        context,
      });
    }
  );

export const ExecutionTemplateBuildStatusPollSchema =
  SandboxEnvironmentBuildStatusPollFieldsSchema.omit({ environmentId: true })
    .extend({ templateId: z.string().min(1) })
    .strict()
    .superRefine((build, context) => {
      applySandboxEnvironmentConstraint({
        constraint: SandboxEnvironmentBuildExcerptConstraintSchema,
        value: build,
        context,
      });
    });

export const ListExecutionTemplateBuildStatusesResponseSchema = z
  .object({
    builds: z.array(ExecutionTemplateBuildStatusPollSchema),
  })
  .strict();
