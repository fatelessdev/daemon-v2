import path from 'node:path';

import { z } from 'zod';

import {
  DatasetLinkSchema,
  DatasetParamsSchema,
  DatasetTaskFileSchema,
  DatasetTaskMetadataSchema,
  DatasetTaskRefSchema,
  DatasetTasksResponseSchema,
  DatasetVisibility,
  ImportDatasetRequestSchema,
  PublishedDatasetSchema,
} from '@factory/common/api/datasets';
import {
  EvalRunStatusSchema,
  EvaluationSkillSchema,
  EvaluationTrialCountSchema,
} from '@factory/common/api/evaluations';
import {
  CreateEvaluationRequestSchema,
  EvaluationArtifactParamsSchema,
  EvaluationArtifactSchema,
  EvaluationExtraDroidCliFlagsInputSchema,
  EvaluationListQuerySchema,
  EvaluationPresetIdSchema,
  EvaluationPresetInputSchema,
  EvaluationPresetSchema,
  EvaluationRunSortField,
  EvaluationSchema,
  EvaluationRunningTrialSchema,
  EvaluationRunSummarySchema,
  EvaluationSortDirection,
  EvaluationStatusResponseSchema,
  EvaluationTrialOutcome,
  EvaluationTrialSchema,
} from '@factory/common/api/v0/evaluations';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '@factory/common/api/v0/pagination';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

export const listEvalRunsSchema = PaginationQuerySchema.extend({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe('Maximum runs to return (1-100; default 20).'),
  dataset: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe(
      "Only runs of these datasets, matched exactly against a run's dataset name, e.g. 'my-org-dataset'."
    ),
  model: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe(
      "Only runs that requested these models, matched exactly against a run's model field."
    ),
  status: z
    .array(EvalRunStatusSchema)
    .min(1)
    .optional()
    .describe('Only runs in these reported statuses.'),
  search: EvaluationListQuerySchema.shape.search,
  runLabelPrefix: EvaluationListQuerySchema.shape.runLabelPrefix,
  sortBy: z
    .nativeEnum(EvaluationRunSortField)
    .optional()
    .describe(
      'Field to order runs by (default startedAt); runs that did not record it come last.'
    ),
  sortDirection: z
    .nativeEnum(EvaluationSortDirection)
    .optional()
    .describe('Order direction (default desc).'),
});

const DATASET_REF_DESCRIPTION =
  'Dataset from evals datasets list: its name for its latest tasks, name@<tag> for the tasks a tag points at, or name@sha256:<digest> for one exact snapshot.';

const offsetCursorSchema = z
  .string()
  .regex(/^[0-9]+$/)
  .optional()
  .describe('Pass pagination.nextCursor from the previous page.');

export const listDatasetsSchema = z
  .object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(50)
      .describe('Maximum datasets to return (1-100; default 50).'),
    cursor: offsetCursorSchema,
  })
  .strict();

export const listDatasetsResultSchema = z.object({
  datasets: z.array(
    PublishedDatasetSchema.pick({
      name: true,
      digest: true,
      taskCount: true,
      visibility: true,
      publishedAt: true,
    })
  ),
  /** Every dataset linked to a GitHub repository the caller can read, on each page. */
  links: z.array(DatasetLinkSchema),
  pagination: PaginationMetaSchema,
});

export const readDatasetSchema = z
  .object({
    dataset: z.string().min(1).max(512).describe(DATASET_REF_DESCRIPTION),
    tasks: z
      .array(DatasetTaskRefSchema)
      .min(1)
      .max(20)
      .optional()
      .describe(
        'Task names to inspect (1-20), returned in taskDetails instead of the task list. Previews share one output budget, in order.'
      ),
    files: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .optional()
      .describe(
        "With tasks: only these paths from each task, as files or directories relative to the task (for example 'instruction.md' or 'tests'). Each task lists the paths it lacks in missingFiles."
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(100)
      .describe('Maximum tasks to list (1-200; default 100).'),
    cursor: offsetCursorSchema,
  })
  .strict();

const datasetTaskSummarySchema = z.object({
  name: z.string(),
  path: z.string(),
  metadata: DatasetTaskMetadataSchema.nullable(),
});

export const readDatasetResultSchema = PublishedDatasetSchema.pick({
  name: true,
  digest: true,
  taskCount: true,
  publishedAt: true,
  visibility: true,
  importedFrom: true,
}).extend({
  tags: DatasetTasksResponseSchema.shape.tags,
  tasks: z.array(datasetTaskSummarySchema).optional(),
  pagination: PaginationMetaSchema.optional(),
  taskDetails: z
    .array(
      datasetTaskSummarySchema.extend({
        files: z.array(
          DatasetTaskFileSchema.extend({
            reason: z
              .enum([
                ...DatasetTaskFileSchema.shape.reason.unwrap().options,
                'omitted',
              ])
              .optional(),
          })
        ),
        filesTruncated: z.boolean(),
        missingFiles: z.array(z.string()).optional(),
      })
    )
    .optional(),
});

export const checkoutDatasetSchema = z
  .object({
    dataset: readDatasetSchema.shape.dataset,
    directory: z
      .string()
      .refine(
        (directory) => path.isAbsolute(directory),
        'Expected an absolute path'
      )
      .describe(
        "Absolute path of a new or empty directory to clone the dataset's source into, with main at the commit its current tasks were published from and no remote."
      ),
  })
  .strict();

export const checkoutDatasetResultSchema = readDatasetResultSchema
  .omit({ tasks: true, pagination: true, taskDetails: true })
  .extend({ directory: z.string(), commit: z.string() });

export const readEvalRunSchema = z
  .object({
    evalRunId: z
      .string()
      .min(1)
      .max(256)
      .describe('Evaluation run ID from evals runs list or evals runs create.'),
    trials: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .optional()
      .describe(
        'Trial names, task names, or task IDs to return in full with their artifact list: take them from passingTrials or nonPassingTrials, or use task names as evals datasets read lists them.'
      ),
    artifactIds: z
      .array(EvaluationArtifactParamsSchema.shape.artifactId)
      .min(1)
      .max(20)
      .optional()
      .describe(
        'Artifact IDs from trial artifact lists or runArtifacts (1-20). Returns one excerpt of up to 16,000 characters per artifact instead of the run summary. Excerpts share the 64 KB output limit, in the order given.'
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'With one artifact in artifactIds: character offset to continue from (its nextOffset), or just under previewLength to read the end.'
      ),
    taskOutcomes: z
      .literal(true)
      .optional()
      .describe(
        "Return every reported trial's task name, outcome and reward in taskOutcomes, in place of the trial lists and usage."
      ),
  })
  .strict();

// Results saved by older CLIs can carry outcomes since removed, such as 'pending'.
const TrialOutcomeSchema = z
  .nativeEnum(EvaluationTrialOutcome)
  .optional()
  .catch(undefined);

const { outcomes: OutcomesSchema } = EvaluationRunSummarySchema.shape;

const ArtifactRefSchema = EvaluationArtifactSchema.pick({
  artifactId: true,
  relativePath: true,
  contentType: true,
  sizeBytes: true,
  sessionId: true,
}).extend({ evalRunId: z.string() });

export const readEvalRunResultSchema = z.object({
  run: EvaluationStatusResponseSchema.optional(),
  // Results saved by older CLIs omit running and queued.
  outcomes: OutcomesSchema.extend({
    running: OutcomesSchema.shape.running.optional(),
    queued: OutcomesSchema.shape.queued.optional(),
  }).optional(),
  usage: EvaluationRunSummarySchema.shape.usage.optional(),
  runningTrials: z
    .array(
      EvaluationRunningTrialSchema.extend({ elapsedSeconds: z.number().int() })
    )
    .nullable()
    .optional(),
  queuedTasks: EvaluationRunSummarySchema.shape.queuedTasks.optional(),
  runArtifacts: z.array(ArtifactRefSchema).optional(),
  passingTrials: z
    .array(EvaluationTrialSchema.pick({ taskName: true, trialName: true }))
    .optional(),
  taskOutcomes: z
    .array(
      EvaluationTrialSchema.pick({ taskName: true, reward: true }).extend({
        outcome: TrialOutcomeSchema,
      })
    )
    .optional(),
  nonPassingTrials: z
    .array(
      EvaluationTrialSchema.pick({
        taskId: true,
        taskName: true,
        trialName: true,
        reward: true,
        failureMode: true,
        exceptionType: true,
        exceptionMessage: true,
        testsPassed: true,
        testsTotal: true,
      }).extend({ outcome: TrialOutcomeSchema })
    )
    .optional(),
  trials: z
    .array(
      EvaluationTrialSchema.extend({
        outcome: TrialOutcomeSchema,
        artifacts: z.array(ArtifactRefSchema),
      })
    )
    .optional(),
  unmatchedTrials: z.array(z.string()).optional(),
  artifacts: z
    .array(
      z.object({
        artifactId: z.string(),
        text: z.string(),
        nextOffset: z.number().int().nullable(),
        previewLength: z.number().int(),
        previewTruncated: z.boolean(),
      })
    )
    .optional(),
});

const presetDatasetFields =
  EvaluationPresetInputSchema.shape.datasets.element.shape;

const evalRunDatasetsSchema = z
  .array(
    z
      .object({
        dataset: presetDatasetFields.dataset.describe(DATASET_REF_DESCRIPTION),
        taskNames: presetDatasetFields.taskNames.describe(
          'Task names to run; omit to run every task the dataset has when the run starts.'
        ),
      })
      .strict()
  )
  .min(1)
  .max(30);

export const createEvalRunSchema = z
  .object({
    datasets: evalRunDatasetsSchema.describe(
      'Datasets to run. Each starts its own paid run; several share runLabel and split taskConcurrency.'
    ),
    runLabel: CreateEvaluationRequestSchema.shape.runLabel.describe(
      'Label recorded on every run started, for runLabelPrefix in evals runs list. Several datasets or a presetId get a generated label when omitted.'
    ),
    presetId: CreateEvaluationRequestSchema.shape.presetId.describe(
      'ID of the preset from evals presets list these runs start from, recorded on every run. Omit for runs that do not come from a preset.'
    ),
    nTrials: EvaluationTrialCountSchema.optional().describe(
      'Trials each task reports (1-20; default 1). Trials an earlier run with the same configuration produced on the same task content count, so only the missing ones run.'
    ),
    model: z
      .string()
      .min(1)
      .describe('Factory model ID the agent runs with, e.g. from /model.'),
    reasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .optional()
      .describe(
        "Reasoning effort; must be supported by the model. Defaults to the model's default."
      ),
    agent: CreateEvaluationRequestSchema.shape.agent
      .default('droid')
      .describe(
        'droid for the latest CLI, or droid@<version> to pin one this environment installs.'
      ),
    taskConcurrency:
      CreateEvaluationRequestSchema.shape.taskConcurrency.describe(
        "Tasks run in parallel, split across the datasets with at least one each. Each dataset's share is capped by the organization's per-run limit (30 unless an admin changed it), and a person's live runs together by the per-user limit (90 unless an admin changed it). The API defaults to 1."
      ),
    env: CreateEvaluationRequestSchema.shape.env.describe(
      'Environment variables set in every task sandbox, like Harbor --env, e.g. a dataset README asks for DB_TYPE=duckdb.'
    ),
    droidCliFlags: EvaluationExtraDroidCliFlagsInputSchema.describe(
      'Extra droid exec flags appended after the model flags.'
    ),
    skills: z
      .array(z.string().min(1))
      .min(1)
      .max(16)
      .optional()
      .describe(
        'Organization skill names or 64-character skill IDs to activate in every task.'
      ),
  })
  .strict()
  .refine(
    (input) => (input.taskConcurrency ?? 1) >= input.datasets.length,
    'taskConcurrency must allow at least one task per dataset.'
  );

/** One entry per dataset: `runs` were submitted, `failures` were not confirmed. */
export const createEvalRunResultSchema = z.object({
  runLabel: z.string().optional(),
  runs: z.array(
    EvaluationSchema.extend({ request: CreateEvaluationRequestSchema })
  ),
  failures: z.array(z.object({ dataset: z.string(), error: z.string() })),
});

/**
 * A preset as the preset tools report it. Skills keep only the identity
 * evals runs create accepts. A dataset lists its task names or, in the preset
 * list, only their count; neither is present when it runs every task.
 */
export const saveEvalPresetResultSchema = EvaluationPresetSchema.omit({
  skills: true,
}).extend({
  datasets: z.array(
    z.object({
      dataset: z.string(),
      taskNames: z.array(z.string()).optional(),
      taskCount: z.number().int().positive().optional(),
    })
  ),
  skills: z.array(EvaluationSkillSchema.pick({ id: true, name: true })),
});

export const listEvalPresetsSchema = z
  .object({
    presetId: EvaluationPresetIdSchema.optional().describe(
      'Read only this preset, including its task names and notes. Omit to list every preset without task names or notes.'
    ),
  })
  .strict();

export const listEvalPresetsResultSchema = z.object({
  presets: z.array(saveEvalPresetResultSchema),
});

const presetInputFields = EvaluationPresetInputSchema.shape;

export const saveEvalPresetSchema = z
  .object({
    presetId: EvaluationPresetIdSchema.optional().describe(
      'ID from evals presets list of the preset to replace. Omit to create a new preset.'
    ),
    name: presetInputFields.name.describe(
      'Preset name, unique in the organization ignoring case.'
    ),
    datasets: evalRunDatasetsSchema.describe(
      'Datasets the preset runs. Each starts its own run at launch. Saving pins each dataset to the snapshot its reference selects now, as name@sha256:<digest>.'
    ),
    // No `.min(1)`: a preset may have no skills, and a full evals presets list
    // read returns `skills: []` that a replace must be able to resend.
    skills: z
      .array(z.string().min(1))
      .max(16)
      .optional()
      .describe(
        'Organization skill names or 64-character skill IDs to activate in every task, pinned to their current revision when saved. When replacing, IDs from the preset keep their pinned revision, while names select the current one.'
      ),
    notes: presetInputFields.notes.describe(
      'Markdown for whoever runs the preset: task overview, known quirks, what to watch in traces (1 to 10,000 characters). When replacing, pass the notes from `evals presets list` with `presetId` to keep them; omitting clears them.'
    ),
  })
  .strict();

const datasetReviewFields = {
  repo: z
    .string()
    .min(1)
    .describe('Absolute path of the Git repository holding the tasks.'),
  commit: z
    .string()
    .min(1)
    .describe(
      'Commit to publish. Only committed files are published, and refs/heads/main must point at this commit.'
    ),
  name: DatasetParamsSchema.shape.name.describe(
    'Dataset name, e.g. "support-triage" or "acme/support-triage". Publishing to an existing dataset moves its latest tag to these tasks.'
  ),
  description: z
    .string()
    .min(1)
    .max(4096)
    .describe('What the dataset measures, for people choosing it later.'),
  visibility: z
    .nativeEnum(DatasetVisibility)
    .describe(
      'private: only the publisher can see, run, and change the dataset. organization: every organization member can. The user must choose; never pick for them. A dataset keeps the visibility it was first published with.'
    ),
  tasksDir: z
    .string()
    .min(1)
    .default('tasks')
    .describe(
      'Directory, relative to the repository root, whose subdirectories with a task.toml are the tasks.'
    ),
  tags: ImportDatasetRequestSchema.shape.tags,
};

const datasetReviewIdField = z
  .string()
  .uuid()
  .describe('reviewId returned by evals datasets review.');

const datasetImportFields = {
  source: ImportDatasetRequestSchema.shape.source.describe(
    "Public Harbor source to copy: an HTTP(S) Git repository URL (GitHub, GitLab, Hugging Face, or any host; its tasks are the subfolders of tasks/, or of the folder /tree/<branch>/<folder> names), a registry.json URL, a Harbor Hub org/name[@ref], or a Harbor registry name@version. End a Git or registry.json URL with #name[@version] to pick a registry.json dataset. The dataset takes the source's name: the Hub org/name, the registry dataset name, or the Git repository's owner/repo."
  ),
};

export const importDatasetSchema = z
  .object({
    ...datasetImportFields,
    visibility: datasetReviewFields.visibility,
    tags: datasetReviewFields.tags,
  })
  .strict();

/**
 * Input to evals datasets review: the committed Harbor task repository and the
 * dataset to publish it as, frozen for approval. Review uploads nothing.
 */
export const reviewDatasetSchema = z.object(datasetReviewFields).strict();

/**
 * Input to evals datasets publish: only a reviewId, so what is uploaded is
 * exactly the review the user approved, never values the caller restates.
 */
export const publishDatasetSchema = z
  .object({ reviewId: datasetReviewIdField })
  .strict();

const datasetArtifactSummarySchema = z.object({
  digest: z.string(),
  size: z.number().int(),
});

/**
 * What review froze, for the user to inspect before approving: the reviewId
 * publish takes, the dataset, at most the first 100 tasks, the artifact
 * digests, and the Git history publishing shares.
 */
export const reviewDatasetResultSchema = z.object({
  reviewId: z.string(),
  dataset: z.string(),
  visibility: z.nativeEnum(DatasetVisibility),
  tags: z.array(z.string()),
  commit: z.string(),
  taskCount: z.number().int(),
  tasks: z.array(datasetTaskSummarySchema),
  bundle: datasetArtifactSummarySchema,
  history: z.object({
    commitCount: z.number().int(),
    firstCommitDate: z.string(),
  }),
  warnings: z.array(z.string()),
  notice: z.string(),
});

export const importDatasetResultSchema = z.object({
  dataset: z.string(),
  visibility: z.nativeEnum(DatasetVisibility),
  apiHost: z.string(),
  digest: z.string(),
  taskCount: z.number().int(),
  importedFrom: PublishedDatasetSchema.shape.importedFrom,
  publishedAt: z.number().int(),
  notice: z.string(),
});

/** The dataset as the server reported it after publish verified it against the approved review. */
export const publishDatasetResultSchema = z.object({
  dataset: z.string(),
  visibility: z.nativeEnum(DatasetVisibility),
  apiHost: z.string(),
  digest: z.string(),
  taskCount: z.number().int(),
  sourceCommit: z.string(),
  bundleDigest: z.string(),
  uploadId: z.string(),
  publishedAt: z.number().int(),
  notice: z.string(),
});
