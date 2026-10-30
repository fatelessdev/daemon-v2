import { z } from 'zod';

import {
  EvaluationDatasetScope,
  EvaluationRunSortField,
  EvaluationSortDirection,
  PublicEvaluationDatasetSource,
} from './enums';
import { SessionSettingsSchema } from '../../../session/settings/schema';
import { SESSION_TAG_SUBAGENT } from '../../../session/tags/constants';
import {
  DATASET_SHA256_DIGEST_PATTERN,
  DATASET_TASK_NAME_MAX_LENGTH,
} from '../../datasets/constants';
import {
  DatasetTaskMetadataSchema,
  DatasetTaskNameSchema,
  DatasetTaskRefSchema,
} from '../../datasets/schemas';
import {
  DroidAgentSchema,
  EvalRunLineageSchema,
  EvalRunStatusSchema,
  EvalRunIdSchema,
  EvaluationTaskConcurrencySchema,
  EvaluationSkillSchema,
  EvaluationSkillBundlesSchema,
  EvaluationSkillsSchema,
} from '../../evaluations/schemas';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '../pagination/schemas';

/** Responses strip unknown keys so released clients accept additive fields; inputs stay strict. */

const PublicDatasetFieldsSchema = z
  .object({
    source: z.nativeEnum(PublicEvaluationDatasetSource),
    name: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/),
    version: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/),
  })
  .strict();

/** Public discovery identities never use the private publication schema. */
export const PublicEvaluationDatasetParamsSchema =
  PublicDatasetFieldsSchema.refine(
    ({ source, name }) =>
      (source === PublicEvaluationDatasetSource.HarborHub) ===
      name.includes('/'),
    'Hub datasets require org/name; registry datasets require a bare name.'
  );

export const PublicEvaluationTaskParamsSchema =
  PublicDatasetFieldsSchema.extend({
    taskName: DatasetTaskNameSchema,
  }).refine(
    ({ source, name }) =>
      (source === PublicEvaluationDatasetSource.HarborHub) ===
      name.includes('/'),
    'Hub datasets require org/name; registry datasets require a bare name.'
  );

export const PublicEvaluationDatasetVersionSchema =
  PublicDatasetFieldsSchema.extend({
    /** Pinned ref runs use; Hub revisions pin to their content digest. */
    reference: z.string().min(1),
    description: z.string(),
    sourceUrl: z.string().url(),
    digest: z.string().optional(),
    taskCount: z.number().int().nonnegative().optional(),
    /** Present when Harbor Hub has confirmed the canonical revision. */
    hub: z
      .object({
        revision: z.number().int().positive(),
        tags: z.array(z.string()),
        withdrawn: z.boolean(),
      })
      .strip()
      .optional(),
  }).strip();
export const PublicEvaluationDatasetImportIdSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/);
export const PublicEvaluationDatasetImportParamsSchema = z
  .object({ importId: PublicEvaluationDatasetImportIdSchema })
  .strict();
/** A public dataset version pinned into an organization's library. */
export const PublicEvaluationDatasetImportSchema =
  PublicEvaluationDatasetVersionSchema.extend({
    importId: PublicEvaluationDatasetImportIdSchema,
    importedAt: z.number().int().nonnegative(),
  }).strip();
export const PublicEvaluationDatasetSchema = z
  .object({
    source: z.nativeEnum(PublicEvaluationDatasetSource),
    name: z.string(),
    versions: z.array(PublicEvaluationDatasetImportSchema).min(1),
  })
  .strip();
export const PublicEvaluationDatasetsResponseSchema = z
  .object({
    datasets: z.array(PublicEvaluationDatasetSchema),
  })
  .strip();
const PresetDroidCliFlagSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(
    (flag) => !/^(?:--model(?:=|$)|--reasoning-effort(?:=|$)|-[mr])/.test(flag),
    'Model and reasoning effort are selected at launch.'
  );
/** Reusable eval run configuration; model settings are supplied at launch. */
export const EvaluationPresetInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    dataset: z.string().min(1).max(512),
    taskConcurrency: EvaluationTaskConcurrencySchema,
    taskNames: z.array(DatasetTaskRefSchema).min(1).max(10_000).optional(),
    skills: EvaluationSkillsSchema.default([]),
    /** Appended after the launch-time model flags. */
    droidCliFlags: z.array(PresetDroidCliFlagSchema).max(64).default([]),
    /** Markdown guidance for whoever runs the preset: task overview, quirks, what to watch. */
    notes: z.string().trim().min(1).max(10_000).optional(),
  })
  .strict();

export const EvaluationPresetIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const EvaluationPresetParamsSchema = z
  .object({
    presetId: EvaluationPresetIdSchema,
  })
  .strict();
export const EvaluationPresetSchema = EvaluationPresetInputSchema.extend({
  taskNames: z.array(z.string()).optional(),
  // Readers must accept notes saved under a future, larger limit.
  notes: z.string().optional(),
  id: EvaluationPresetIdSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strip();
export const EvaluationPresetsResponseSchema = z
  .object({
    presets: z.array(EvaluationPresetSchema),
  })
  .strip();

export const PublicEvaluationDatasetDetailSchema =
  PublicEvaluationDatasetVersionSchema.extend({
    taskCount: z.number().int().nonnegative(),
    tasks: z.array(
      z
        .object({
          name: z.string(),
          path: z.string(),
          metadata: DatasetTaskMetadataSchema.optional(),
        })
        .strip()
    ),
  }).strip();

export const EvaluationSkillsResponseSchema = z
  .object({
    skills: z.array(EvaluationSkillSchema),
    unavailable: z.array(
      z.object({ marketplace: z.string(), reason: z.string() }).strip()
    ),
  })
  .strip();

const MAX_DIRECT_EVALUATION_TASKS = 10_000;

/**
 * A base64 unified diff of at most 3 MB (about 45,000 lines), decoded here
 * only to prove it is one. The bound is the request body: the deployment
 * accepts about 4.5 MB in total, shared with any skill bundles.
 */
const RepositoryPatchSchema = z
  .string()
  .max(4_000_000)
  .refine(
    (value) =>
      value.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(value) &&
      /^(?:diff --git |@@ -\d)/m.test(atob(value)),
    'repositoryPatch must be a base64-encoded unified diff.'
  );

export const EvaluationSkillParamsSchema = EvaluationSkillSchema.pick({
  id: true,
  marketplace: true,
});

export const CreateEvaluationRequestSchema = z.object({
  dataset: z.string().min(1).max(512),
  skills: EvaluationSkillsSchema.optional(),
  /** Unpublished skill files, staged privately for this run without catalog publication. */
  skillBundles: EvaluationSkillBundlesSchema.optional(),
  /** Factory Droid, optionally pinned to a full CLI version the environment serves. */
  agent: DroidAgentSchema,
  /** Raw `droid exec` flags; must select a model with `--model`. */
  droidCliFlags: z.array(z.string().min(1).max(4_096)).min(1).max(64),
  /** Staged privately into each task sandbox; never recorded on the run. */
  droidSettings: z.record(z.unknown()).optional(),
  /**
   * One unified diff, committed onto every declared revision of each
   * repository-backed task's checkout before the agent starts, so the
   * declared branches keep their relative diff. Accepted only for
   * organization datasets whose selected tasks all declare a repository.
   */
  repositoryPatch: RepositoryPatchSchema.optional(),
  /** Records the agent's HTTP and WebSocket traffic, with credentials redacted; defaults to true. */
  recordRequests: z.boolean().optional(),
  /** Concurrent tasks per run; defaults to 1. */
  taskConcurrency: EvaluationTaskConcurrencySchema.optional(),
  /** Env for every task sandbox, like Harbor's `--env`; Compose files interpolate it. */
  env: z.record(z.string()).optional(),
  tasks: z
    .array(DatasetTaskRefSchema)
    .min(1)
    .max(MAX_DIRECT_EVALUATION_TASKS)
    .optional(),
});

export const EvaluationSchema = z
  .object({
    /** Platform-minted run id; the handle for polling evaluation status. */
    evalRunId: EvalRunIdSchema,
    /** Harbor dataset ref the run evaluates. */
    dataset: z.string().min(1),
    agent: DroidAgentSchema,
    datasetDigest: z.string().regex(DATASET_SHA256_DIGEST_PATTERN).optional(),
  })
  .strip();

export const EvalRunIdParamsSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
  })
  .strict();

/** A safe artifact projection, without defaults or today's model-catalog validation. */
export const EvaluationSessionSettingsSchema = SessionSettingsSchema.pick({
  model: true,
  allowSubagentsInScripts: true,
  enabledToolIds: true,
  disabledToolIds: true,
  restrictToolIds: true,
  compactionThresholdCheckEnabled: true,
}).extend({
  reasoningEffort: z.string().optional(),
  tags: SessionSettingsSchema.shape.tags.transform((tags) =>
    tags
      ?.filter((tag) => tag.name === SESSION_TAG_SUBAGENT)
      .map((tag) => ({
        name: tag.name,
        metadata: tag.metadata?.callingSessionId
          ? { callingSessionId: tag.metadata.callingSessionId }
          : undefined,
      }))
  ),
  interactionMode: z.string().optional(),
  autonomyLevel: z.string().optional(),
  toolExecutionMode: z.string().optional(),
  compactionModel: z.string().optional(),
  effectiveFactoryRouterModel: z
    .object({
      modelId: z.string(),
      reasoningEffort: z.string(),
    })
    .optional(),
});

export const EvaluationArtifactParamsSchema = EvalRunIdParamsSchema.extend({
  artifactId: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Verified UTF-8 file preview; settings contain only the safe projection. */
export const EvaluationArtifactPreviewSchema = z
  .object({
    text: z.string(),
    truncated: z.boolean(),
  })
  .strip();

/**
 * A reported run. Nullable fields were not recorded (yet). `dataset`,
 * `datasetVersion` and `datasetDigest` are the parts of the Harbor ref the
 * run was submitted against; the dataset surface keys off them.
 */
export const EvaluationStatusResponseSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
    startedAt: z.string().min(1),
    dataset: z.string().nullable(),
    datasetVersion: z.string().nullable(),
    datasetDigest: z.string().nullable(),
    model: z.string().nullable(),
    reasoningEffort: z.string().nullable(),
    submittedBy: z.string().nullable(),
    status: EvalRunStatusSchema.nullable(),
    finishedAt: z.string().nullable(),
    score: z.number().nullable(),
    maxScore: z.number().nullable(),
    passed: z.boolean().nullable(),
    accuracy: z.number().nullable(),
    /** Selected tasks, including queued tasks; absent when not recorded. */
    taskCount: z.number().int().nonnegative().optional(),
    /** Tasks the runner may run at once; absent when not recorded. */
    taskConcurrency: z.number().int().positive().optional(),
    /** Skills loaded into every trial; absent when none were recorded. */
    skills: z.array(EvaluationSkillSchema).optional(),
    /** sha256 of the unreleased droid build the run pinned; absent for release runs. */
    agentBinarySha256: z.string().optional(),
    /** Checkout HEAD that build came from, and whether its tree had uncommitted changes. */
    agentSourceSha: z.string().optional(),
    agentSourceDirty: z.boolean().optional(),
    /** The submitter's name for the run; absent when none was recorded. */
    runLabel: z.string().optional(),
    /** The run's place in a benchmark round; absent when none was recorded or its role is unknown. */
    lineage: EvalRunLineageSchema.optional().catch(undefined),
  })
  .strip();

/**
 * Comma-separated exact values; an empty value matches runs that did not
 * record the field. The array input keeps the route framework's query typing
 * satisfiable, as in ListExecutionTemplateBuildStatusesQuerySchema.
 */
const FilterValuesSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => (typeof value === 'string' ? value.split(',') : value))
  .optional();

export const EvaluationRunFilterQuerySchema = z
  .object({
    dataset: FilterValuesSchema.describe('Only list runs of these datasets'),
    model: FilterValuesSchema.describe('Only list runs of these models'),
    submittedBy: FilterValuesSchema.describe(
      'Only list runs submitted by these principal ids'
    ),
    status: FilterValuesSchema.describe('Only list runs in these statuses'),
  })
  .strict();

export const EvaluationListQuerySchema = PaginationQuerySchema.merge(
  EvaluationRunFilterQuerySchema
)
  .extend({
    search: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Case-insensitive substring match on run id, dataset, dataset version, model, or submitter'
      ),
    runLabelPrefix: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Only list runs whose label starts with this prefix, such as every run of one benchmark round'
      ),
    sortBy: z
      .nativeEnum(EvaluationRunSortField)
      .default(EvaluationRunSortField.StartedAt)
      .describe('Field to order runs by; ties list the newest run first'),
    sortDirection: z
      .nativeEnum(EvaluationSortDirection)
      .default(EvaluationSortDirection.Desc)
      .describe(
        'Order direction; runs that did not record the field come last'
      ),
  })
  .strict();

export const EvaluationRunFacetsQuerySchema =
  EvaluationRunFilterQuerySchema.pick({ dataset: true }).strict();

/** One filterable value across the organization's reported runs. */
export const EvaluationRunFacetSchema = z
  .object({
    /** Stored value; empty when the run did not record the field. */
    value: z.string(),
    /** Display name; submitter ids resolve to emails, other fields repeat the value. */
    label: z.string(),
    count: z.number().int().nonnegative(),
  })
  .strip();

export const EvaluationRunFacetsResponseSchema = z
  .object({
    dataset: z.array(EvaluationRunFacetSchema),
    model: z.array(EvaluationRunFacetSchema),
    submittedBy: z.array(EvaluationRunFacetSchema),
    status: z.array(EvaluationRunFacetSchema),
  })
  .strip();

export const EvaluationListResponseSchema = z
  .object({
    evaluations: z.array(EvaluationStatusResponseSchema),
    pagination: PaginationMetaSchema,
  })
  .strip();

/** One Harbor trial of an evaluation; nullable fields were not recorded. */
export const EvaluationTrialSchema = z
  .object({
    taskId: z.string().min(1),
    taskName: z.string().nullable(),
    trialName: z.string().min(1),
    reward: z.number().nullable(),
    passed: z.boolean().nullable(),
    failureMode: z.string().nullable(),
    exceptionType: z.string().nullable(),
    exceptionMessage: z.string().nullable(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    inputTokens: z.number().int().nullable(),
    cacheReadTokens: z.number().int().nullable(),
    cacheWriteTokens: z.number().int().nullable(),
    outputTokens: z.number().int().nullable(),
    thinkingTokens: z.number().int().nullable(),
    factoryCredits: z.number().int().nullable(),
    agentDurationMs: z.number().int().nullable(),
    testsTotal: z.number().int().nullable(),
    testsPassed: z.number().int().nullable(),
    testsFailed: z.number().int().nullable(),
    testsSkipped: z.number().int().nullable(),
  })
  .strip();

export const EvaluationTrialsResponseSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
    trials: z.array(EvaluationTrialSchema),
  })
  .strip();

/**
 * One artifact file preserved for an evaluation. `sessionId` links a trial
 * transcript to the Droid session that produced it. Storage locations are
 * internal; downloads are a separate concern.
 */
export const EvaluationArtifactSchema = z
  .object({
    artifactId: z.string().min(1),
    taskId: z.string().nullable(),
    trialName: z.string().nullable(),
    sessionId: z.string().nullable(),
    relativePath: z.string().min(1),
    contentType: z.string().nullable(),
    sizeBytes: z.number().int().nullable(),
    createdAt: z.string().nullable(),
  })
  .strip();

export const EvaluationArtifactsResponseSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
    artifacts: z.array(EvaluationArtifactSchema),
  })
  .strip();

/** The skill files staged into every trial, recorded once at dispatch. */
export const EvaluationRunSkillsResponseSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
    skills: EvaluationSkillBundlesSchema,
  })
  .strip();

/** Search params shared by the evaluation library, dataset, and run pages. */
export const EvaluationDatasetSearchSchema = z.object({
  tab: z.enum(['runs', 'tasks', 'presets']).optional().catch(undefined),
  source: z
    .nativeEnum(PublicEvaluationDatasetSource)
    .optional()
    .catch(undefined),
  version: z.string().min(1).optional().catch(undefined),
  task: z
    .string()
    .min(1)
    .max(DATASET_TASK_NAME_MAX_LENGTH)
    .optional()
    .catch(undefined),
  /** The Droid chat kept open beside the page. */
  sessionId: z.string().uuid().optional().catch(undefined),
  /** A Droid chat about to launch beside the page. */
  draftId: z.string().uuid().optional().catch(undefined),
  scope: z.nativeEnum(EvaluationDatasetScope).optional().catch(undefined),
  trial: z.string().min(1).optional().catch(undefined),
  /** The preset a new run starts from. */
  preset: z.string().min(1).optional().catch(undefined),
});
