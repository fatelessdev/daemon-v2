import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import {
  DatasetTaskFileSchema,
  DatasetTaskMetadataSchema,
  DatasetTaskRefSchema,
  DatasetVersionParamsSchema,
  DatasetVisibility,
} from '@factory/common/api/datasets';
import {
  EvalRunStatusSchema,
  EvaluationSkillSchema,
} from '@factory/common/api/evaluations';
import { SoftwareFactoryWorkstreamProposalSchema } from '@factory/common/api/software-factory';
import {
  CreateEvaluationRequestSchema,
  EvaluationArtifactParamsSchema,
  EvaluationArtifactSchema,
  EvaluationDatasetScope,
  EvaluationListQuerySchema,
  EvaluationListResponseSchema,
  EvaluationPresetIdSchema,
  EvaluationPresetInputSchema,
  EvaluationPresetSchema,
  EvaluationRunSortField,
  EvaluationSchema,
  EvaluationSortDirection,
  EvaluationStatusResponseSchema,
  EvaluationTrialSchema,
  PublicEvaluationDatasetSource,
  PublicEvaluationDatasetVersionSchema,
} from '@factory/common/api/v0/evaluations';
import {
  ConcludeExperimentRequestSchema,
  CreateExperimentRequestSchema,
  EXPERIMENT_SEARCH_CREATORS_MAX,
  ExperimentCreatorInputsSchema,
  ExperimentIdSchema,
  ExperimentSearchQuerySchema,
} from '@factory/common/api/v0/experiments';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '@factory/common/api/v0/pagination';
import {
  DEFAULT_SESSION_SEARCH_SESSIONS,
  MAX_SESSION_SEARCH_QUERY_LENGTH,
  MIN_SESSION_SEARCH_QUERY_LENGTH,
} from '@factory/common/session';
import {
  AutomationCreateToolInputSchema,
  AutomationDeleteToolInputSchema,
  AutomationEditToolInputSchema,
  AutomationListToolInputSchema,
  AutomationReadToolInputSchema,
  AutomationRunToolInputSchema,
  AutomationTemplatesListToolInputSchema,
  LoopToolInputSchema,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  DocumentBlockSchema,
  ImageBlockSchema,
  TextBlockSchema,
  ToolResultContentSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import { TOOL_CALL_SUMMARY_PATTERN } from '@factory/utils/toolCallSummary';

import { ExecuteRiskAudience, SearchSessionsScope } from './enums';
import {
  getExecuteRiskCriteria,
  getExecuteRiskGuidance,
  renderExecuteRiskLevels,
} from './executeRiskCriteria';
import { InputJSONSchema } from '../../types';

export const readCliSchema = z.object({
  file_path: z
    .string()
    .describe(
      'The absolute path to the file to read (must be absolute, not relative)'
    ),
  offset: z
    .number()
    .optional()
    .default(1)
    .describe('The line number to start reading from (1-based, defaults to 1)'),
  limit: z
    .number()
    .optional()
    .default(2400)
    .describe('The maximum number of lines to read (defaults to 2400)'),
  line_numbers: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Prefix each returned line with its line number as `12→text`. Ask for this when you need to cite, page, or check a line, instead of re-reading the file through cat -n, nl or sed. Only applicable when reading text files.'
    ),
  image_quality: z
    .enum(['default', 'high'])
    .optional()
    .default('default')
    .describe(
      'Image compression quality. "default" uses standard compression (~200KB), "high" uses higher fidelity (~1MB). Only applicable when reading image files.'
    ),
});

export const readCliStreamResultSchema = ToolResultContentSchema;

export const readCliResultSchema = z
  .union([
    z.string(),
    ImageBlockSchema,
    z.array(z.union([TextBlockSchema, DocumentBlockSchema])),
  ])
  .describe(
    'The contents of the file. For text files: the text content (might be truncated for large files with system notification). For images: the image as a base64 content block. For PDFs: an array containing text description and base64-encoded document data.'
  );

export const executeCliResultSchema = z.object({
  output: z.string().describe('The captured output of the command.'),
  exitCode: z
    .number()
    .int()
    .nullable()
    .describe('The exit code, or null when the process was signalled.'),
  signal: z
    .string()
    .optional()
    .describe('The signal that terminated the process, when one did.'),
  stoppedProcesses: z
    .number()
    .int()
    .optional()
    .describe(
      'How many processes the command left running were stopped as it returned, when any were.'
    ),
  pid: z.number().optional().describe('The managed background job PID.'),
  outputFile: z.string().optional().describe('The background job log path.'),
});

export type ExecuteCliResult = z.infer<typeof executeCliResultSchema>;

export const listComputersSchema = z
  .object({
    serviceAccountId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "List the computers owned by this service account (by id) instead of the current user's (requires Manager role or higher). Use this to find the run target for a CreateAutomation call with runAsServiceAccountId."
      ),
    serviceAccountName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Same as serviceAccountId, but by the service account's name as the user says it (see ListServiceAccounts). Provide one of serviceAccountId or serviceAccountName, not both."
      ),
  })
  .superRefine((data, ctx) => {
    if (data.serviceAccountId && data.serviceAccountName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceAccountName'],
        message:
          'Provide either serviceAccountId or serviceAccountName, not both.',
      });
    }
  });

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
      "Only runs of these datasets, matched exactly against a run's dataset field: the name without 'factory:' or '@version', e.g. 'terminal-bench/terminal-bench-2-1' or 'my-org-dataset'."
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

export const listEvalRunsResultSchema = EvaluationListResponseSchema;

export type ListEvalRunsParams = z.input<typeof listEvalRunsSchema>;
export type ListEvalRunsResult = z.infer<typeof listEvalRunsResultSchema>;

const offsetCursorSchema = z
  .string()
  .regex(/^[0-9]+$/)
  .optional()
  .describe('Pass pagination.nextCursor from the previous page.');

export const listDatasetsSchema = z
  .object({
    scope: z
      .nativeEnum(EvaluationDatasetScope)
      .optional()
      .describe(
        'organization for datasets published by this organization, public for Harbor datasets imported by this organization; omit for both.'
      ),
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

const DatasetCatalogStatusSchema = z.enum(['available', 'forbidden', 'failed']);

export const listDatasetsResultSchema = z.object({
  datasets: z.array(
    z.object({
      scope: z.nativeEnum(EvaluationDatasetScope),
      source: z.nativeEnum(PublicEvaluationDatasetSource).optional(),
      name: z.string(),
      description: z.string().optional(),
      versionCount: z.number().int(),
      versions: z.array(
        z.object({
          version: z.string(),
          reference: z.string(),
          digest: z.string().nullable(),
          taskCount: z.number().int().nullable(),
          withdrawn: z.boolean().optional(),
        })
      ),
    })
  ),
  catalogs: z.object({
    organization: DatasetCatalogStatusSchema.optional(),
    public: DatasetCatalogStatusSchema.optional(),
  }),
  pagination: PaginationMetaSchema,
});

export type ListDatasetsParams = z.input<typeof listDatasetsSchema>;
export type ListDatasetsResult = z.infer<typeof listDatasetsResultSchema>;

export const readDatasetSchema = z
  .object({
    reference: z
      .string()
      .min(1)
      .max(512)
      .describe(
        "Dataset version reference from ListDatasets: 'factory:<name>@<version>' for organization datasets, '<name>@<version>' or '<org>/<name>@<version>' for public datasets."
      ),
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
    checkout: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Organization datasets only: absolute path of a new or empty directory to clone the version's source into, with main at the published commit and no remote."
      ),
  })
  .strict();

export const readDatasetResultSchema = z.object({
  reference: z.string(),
  scope: z.nativeEnum(EvaluationDatasetScope),
  source: z.nativeEnum(PublicEvaluationDatasetSource).optional(),
  name: z.string(),
  version: z.string(),
  digest: z.string().nullable(),
  taskCount: z.number().int(),
  description: z.string().optional(),
  sourceUrl: z.string().optional(),
  publishedAt: z.number().int().optional(),
  visibility: z.nativeEnum(DatasetVisibility).optional(),
  hub: PublicEvaluationDatasetVersionSchema.shape.hub,
  tasks: z
    .array(
      z.object({
        name: z.string(),
        path: z.string(),
        metadata: DatasetTaskMetadataSchema.nullable(),
      })
    )
    .optional(),
  pagination: PaginationMetaSchema.optional(),
  taskDetails: z
    .array(
      z.object({
        name: z.string(),
        path: z.string(),
        metadata: DatasetTaskMetadataSchema.nullable(),
        taskToml: z.string().nullable(),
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
  checkout: z
    .object({
      directory: z.string(),
      commit: z.string(),
    })
    .optional(),
});

export type ReadDatasetParams = z.input<typeof readDatasetSchema>;
export type ReadDatasetResult = z.infer<typeof readDatasetResultSchema>;

export const readEvalRunSchema = z
  .object({
    evalRunId: z
      .string()
      .min(1)
      .max(256)
      .describe('Evaluation run ID from ListEvalRuns or CreateEvalRun.'),
    trials: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .optional()
      .describe(
        'Trial names, task names, or task IDs to return in full with their artifact list: take them from passingTrials or nonPassingTrials, or use task names as ReadDataset lists them.'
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
  })
  .strict();

const TrialOutcomeSchema = z.enum([
  'passed',
  'failed',
  'errored',
  'unscored',
  'pending',
]);

const ArtifactRefSchema = EvaluationArtifactSchema.pick({
  artifactId: true,
  relativePath: true,
  contentType: true,
  sizeBytes: true,
  sessionId: true,
});

const UsageTotalSchema = z.object({
  total: z.number().nullable(),
  reportingTrials: z.number().int(),
});

export const readEvalRunResultSchema = z.object({
  run: EvaluationStatusResponseSchema.optional(),
  outcomes: z
    .object({
      selectedTasks: z.number().int().nullable(),
      reportedTrials: z.number().int(),
      passed: z.number().int(),
      failed: z.number().int(),
      errored: z.number().int(),
      unscored: z.number().int(),
      pending: z.number().int(),
    })
    .optional(),
  usage: z
    .object({
      inputTokens: UsageTotalSchema,
      cacheReadTokens: UsageTotalSchema,
      cacheWriteTokens: UsageTotalSchema,
      outputTokens: UsageTotalSchema,
      thinkingTokens: UsageTotalSchema,
      factoryCredits: UsageTotalSchema,
      agentDurationMs: UsageTotalSchema,
    })
    .optional(),
  runArtifacts: z.array(ArtifactRefSchema).optional(),
  passingTrials: z
    .array(EvaluationTrialSchema.pick({ taskName: true, trialName: true }))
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

export type ReadEvalRunParams = z.input<typeof readEvalRunSchema>;
export type ReadEvalRunResult = z.infer<typeof readEvalRunResultSchema>;

export const createEvalRunSchema = z
  .object({
    dataset: CreateEvaluationRequestSchema.shape.dataset.describe(
      'Dataset version reference from ListDatasets or ReadDataset, passed unchanged.'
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
    tasks: CreateEvaluationRequestSchema.shape.tasks.describe(
      'Task names to run; omit to run every task in the dataset version.'
    ),
    taskConcurrency:
      CreateEvaluationRequestSchema.shape.taskConcurrency.describe(
        'Tasks run in parallel (1-10). The API defaults to 1.'
      ),
    env: CreateEvaluationRequestSchema.shape.env.describe(
      'Environment variables set in every task sandbox, like Harbor --env, e.g. a dataset README asks for DB_TYPE=duckdb.'
    ),
    droidCliFlags: EvaluationPresetInputSchema.shape.droidCliFlags.describe(
      "Extra droid exec flags appended after the model flags, such as a preset's droidCliFlags."
    ),
    recordRequests: CreateEvaluationRequestSchema.shape.recordRequests.describe(
      "Records the agent's model API traffic, credentials redacted; on by default. Pass false only when the user asks."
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
  .strict();

export const createEvalRunResultSchema = EvaluationSchema.extend({
  request: CreateEvaluationRequestSchema,
});

export type CreateEvalRunParams = z.input<typeof createEvalRunSchema>;
export type CreateEvalRunResult = z.infer<typeof createEvalRunResultSchema>;

/**
 * A preset as the preset tools report it. Skills keep only the identity
 * CreateEvalRun accepts, and taskCount is absent when every task runs.
 */
const evalPresetResultSchema = EvaluationPresetSchema.omit({
  skills: true,
}).extend({
  taskCount: z.number().int().positive().optional(),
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
  presets: z.array(evalPresetResultSchema),
});

export type ListEvalPresetsParams = z.input<typeof listEvalPresetsSchema>;
export type ListEvalPresetsResult = z.infer<typeof listEvalPresetsResultSchema>;

const presetInputFields = EvaluationPresetInputSchema.shape;

export const saveEvalPresetSchema = z
  .object({
    presetId: EvaluationPresetIdSchema.optional().describe(
      'ID from ListEvalPresets of the preset to replace. Omit to create a new preset.'
    ),
    name: presetInputFields.name.describe(
      'Preset name, unique in the organization ignoring case.'
    ),
    dataset: presetInputFields.dataset.describe(
      'Dataset version reference from ListDatasets or ReadDataset, passed unchanged.'
    ),
    taskConcurrency: presetInputFields.taskConcurrency.describe(
      'Tasks run in parallel (1-10).'
    ),
    taskNames: presetInputFields.taskNames.describe(
      'Task names to run; omit to run every task in the dataset version.'
    ),
    // No `.min(1)`: a preset may have no skills, and a full ListEvalPresets
    // read returns `skills: []` that a replace must be able to resend.
    skills: z
      .array(z.string().min(1))
      .max(16)
      .optional()
      .describe(
        'Organization skill names or 64-character skill IDs to activate in every task, pinned to their current revision when saved. When replacing, IDs from the preset keep their pinned revision, while names select the current one.'
      ),
    droidCliFlags: presetInputFields.droidCliFlags.describe(
      'Extra Droid CLI flags appended after the model flags at launch. Model and reasoning effort are chosen per run and cannot be stored.'
    ),
    notes: presetInputFields.notes.describe(
      'Markdown for whoever runs the preset: task overview, known quirks, what to watch in traces (1 to 10,000 characters). When replacing, pass the notes from `ListEvalPresets({ presetId })` to keep them; omitting clears them.'
    ),
  })
  .strict();

export const saveEvalPresetResultSchema = evalPresetResultSchema;

export type SaveEvalPresetParams = z.input<typeof saveEvalPresetSchema>;
export type SaveEvalPresetResult = z.infer<typeof saveEvalPresetResultSchema>;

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
  name: DatasetVersionParamsSchema.shape.name.describe(
    'Dataset name, e.g. "support-triage".'
  ),
  version: DatasetVersionParamsSchema.shape.version.describe(
    'Version to publish, e.g. "0.1.0". Published versions are immutable, so any change needs a new version.'
  ),
  description: z
    .string()
    .min(1)
    .max(4096)
    .describe('What the dataset measures, for people choosing it later.'),
  visibility: z
    .nativeEnum(DatasetVisibility)
    .describe(
      'private: only the publisher can see, run, and publish versions. organization: every organization member can. The user must choose; never pick for them. Every version of a dataset keeps the visibility of its first version.'
    ),
  tasksDir: z
    .string()
    .min(1)
    .default('tasks')
    .describe(
      'Directory, relative to the repository root, whose subdirectories with a task.toml are the tasks.'
    ),
};

const datasetReviewIdField = z
  .string()
  .uuid()
  .describe('reviewId returned by the review phase.');

export const createDatasetSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('review'), ...datasetReviewFields }).strict(),
  z
    .object({ phase: z.literal('publish'), reviewId: datasetReviewIdField })
    .strict(),
]);

export const createDatasetLlmSchema = z
  .object({ ...datasetReviewFields, reviewId: datasetReviewIdField })
  .partial()
  .extend({
    phase: z
      .enum(['review', 'publish'])
      .describe(
        'review: validates a committed task repository and freezes it for approval (repo, commit, name, version, description, visibility, optional tasksDir). publish: uploads a frozen review after the user approves it (reviewId).'
      ),
  })
  .strict();

const datasetTaskSummarySchema = z.object({
  name: z.string(),
  path: z.string(),
  metadata: DatasetTaskMetadataSchema.nullable(),
});

const datasetArtifactSummarySchema = z.object({
  digest: z.string(),
  size: z.number().int(),
});

export const createDatasetResultSchema = z.union([
  z.object({
    phase: z.literal('review'),
    reviewId: z.string(),
    reference: z.string(),
    visibility: z.nativeEnum(DatasetVisibility),
    commit: z.string(),
    taskCount: z.number().int(),
    tasks: z.array(datasetTaskSummarySchema),
    bundle: datasetArtifactSummarySchema,
    taskArchive: datasetArtifactSummarySchema,
    history: z.object({
      commitCount: z.number().int(),
      firstCommitDate: z.string(),
    }),
    warnings: z.array(z.string()),
    notice: z.string(),
  }),
  z.object({
    phase: z.literal('publish'),
    reference: z.string(),
    visibility: z.nativeEnum(DatasetVisibility),
    apiHost: z.string(),
    digest: z.string(),
    taskCount: z.number().int(),
    sourceCommit: z.string(),
    bundleDigest: z.string(),
    uploadId: z.string(),
    publishedAt: z.number().int(),
    notice: z.string(),
  }),
]);

export type CreateDatasetParams = z.input<typeof createDatasetSchema>;
export type CreateDatasetResult = z.infer<typeof createDatasetResultSchema>;

export type ListComputersParams = z.infer<typeof listComputersSchema>;

export const listServiceAccountsSchema = z.object({});

export type ListServiceAccountsParams = z.infer<
  typeof listServiceAccountsSchema
>;

export const pickSlackChannelsSchema = z.object({
  preselectedChannelIds: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "Channel ids to show already selected, e.g. an automation's current channels when editing it (see ReadAutomation). The result reports which channels the user added and removed relative to this list."
    ),
  nameFilter: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Case-insensitive substring pre-filled into the picker\'s search box (e.g. "incident"); the user can change it. Not a glob: wildcard channel rules are typed inputs (slackChannelPatterns), not picked here.'
    ),
});

export type PickSlackChannelsParams = z.infer<typeof pickSlackChannelsSchema>;
/** The model's raw arguments: defaults are applied by the executor, not a parser. */
export type ReadCliParams = z.input<typeof readCliSchema>;
/** Validated input for the unified Loop tool executor. */
export type LoopParams = z.infer<typeof LoopToolInputSchema>;

export const linkWorkItemCliSchema = z.object({
  workItemUrl: z
    .string()
    .describe(
      'The Linear URL identifying the work item this session is contributing to, e.g. https://linear.app/acme/issue/PLT-524.'
    ),
});
export type LinkWorkItemParams = z.infer<typeof linkWorkItemCliSchema>;

const createExperimentFields = CreateExperimentRequestSchema.innerType().shape;
const concludeExperimentFields =
  ConcludeExperimentRequestSchema.innerType().shape;
const searchExperimentFields = ExperimentSearchQuerySchema.shape;

const EXPERIMENT_ACTION_FIELDS = {
  create: [
    'title',
    'hypothesis',
    'buildsOn',
    'baseline',
    'evalRunIds',
    'targetDatasets',
    'targetPreset',
  ],
  conclude: [
    'experimentId',
    'resultsText',
    'resultsUri',
    'analysis',
    'metrics',
    'evalRunIds',
    'targetDatasets',
    'targetPreset',
  ],
  search: ['query', 'cursor', 'scope', 'creators'],
} as const;

// Only the Experiment tool caps titles here, so the API still accepts longer
// titles from other clients.
const EXPERIMENT_TOOL_TITLE_MAX_LENGTH = 60;

const EXPERIMENT_REQUIRED_FIELDS = {
  create: ['title', 'hypothesis'],
  conclude: ['experimentId', 'resultsText'],
  search: [],
} as const;

// Per-action requirements live in superRefine rather than a discriminated
// union so the wire JSON schema stays a flat object (see LoopToolInputSchema).
export const experimentCliSchema = z
  .object({
    action: z
      .enum(['create', 'conclude', 'search'])
      .describe('Operation to perform: create, conclude, or search.'),
    title: createExperimentFields.title
      .max(
        EXPERIMENT_TOOL_TITLE_MAX_LENGTH,
        `Title must be at most ${EXPERIMENT_TOOL_TITLE_MAX_LENGTH} characters so it fits on one line in the experiment list; use a short name in plain words, for example "Keep Opus prompt cache warm during sidekick waits".`
      )
      .optional()
      .describe(
        `Short experiment name: the name the user gave, or otherwise 3 to 8 plain words naming what is tested, for example "Keep Opus prompt cache warm during sidekick waits". A name, not a description: at most ${EXPERIMENT_TOOL_TITLE_MAX_LENGTH} characters. Name a model or dataset only when the experiment compares them. Leave ticket keys, variant codes, hashes, and run numbers out; put setup details in the hypothesis. If the user's name is longer, ask for a shorter one, or with no user to ask, shorten it and say so. Required when action is "create".`
      ),
    hypothesis: createExperimentFields.hypothesis
      .optional()
      .describe(
        'Expected result recorded before testing. Required when action is "create".'
      ),
    buildsOn: createExperimentFields.buildsOn.describe(
      'IDs of earlier experiments this one builds on, for example one whose pattern is being reapplied. Only valid for action "create".'
    ),
    experimentId: ExperimentIdSchema.optional().describe(
      'ID returned by the "create" action. Required when action is "conclude".'
    ),
    resultsText: concludeExperimentFields.resultsText
      .optional()
      .describe(
        'Observed results recorded after testing. Required when action is "conclude".'
      ),
    resultsUri: concludeExperimentFields.resultsUri.describe(
      'Optional durable URI for result artifacts. Only valid for action "conclude".'
    ),
    analysis: concludeExperimentFields.analysis.describe(
      'Optional interpretation of the observed result. Only valid for action "conclude".'
    ),
    baseline: createExperimentFields.baseline.describe(
      'Reference result to beat: optional experimentId it came from, its metric values by name, lowerIsBetter for metrics where lower wins (higher wins otherwise), and primaryMetric naming the metric that ranks results (required with more than one metric). Only valid for action "create".'
    ),
    metrics: concludeExperimentFields.metrics.describe(
      'Observed metric values keyed by the baseline metric names (requires a baseline set at create; without one, put the values in resultsText). Only valid for action "conclude".'
    ),
    evalRunIds: createExperimentFields.evalRunIds.describe(
      'IDs of eval runs that test this experiment (for example from CreateEvalRun). Link them as soon as the runs exist; the runs are the source of truth for what was actually measured. Valid for actions "create" and "conclude"; on conclude it replaces the recorded list.'
    ),
    targetDatasets: createExperimentFields.targetDatasets.describe(
      "The datasets the hypothesis is measured on, as the dataset selectors CreateEvalRun takes (from ListDatasets): 'factory:<name>@<version>' for organization datasets, '<name>@<version>' or '<org>/<name>@<version>' for public datasets. List several when the hypothesis is judged on more than one dataset, for example multiple baselines, but only datasets the hypothesis is actually judged on. Record them at create time when known. Valid for actions \"create\" and \"conclude\"; on conclude it replaces the recorded target, including any preset."
    ),
    targetPreset: EvaluationPresetIdSchema.optional().describe(
      'ID of the evaluation preset (from ListEvalPresets) the hypothesis is measured with. The preset is looked up and its dataset added to targetDatasets when not already listed. Record it at create time when known. Valid for actions "create" and "conclude".'
    ),
    query: searchExperimentFields.query.describe(
      'Text to match against titles, hypotheses, results, and analysis, or an exact experiment ID (for example a buildsOn ID). Omit to list the most recent experiments. Only valid for action "search".'
    ),
    cursor: searchExperimentFields.cursor.describe(
      'nextCursor from a previous "search" result, to fetch the next page. Only valid for action "search".'
    ),
    scope: searchExperimentFields.scope.describe(
      '"mine" (default without creators) searches your own experiments; "org" searches everyone\'s in the organization, for shared experiments or teammates\' prior work. Keep the same scope when paging. Only valid for action "search".'
    ),
    creators: ExperimentCreatorInputsSchema.optional().describe(
      `Who created the experiments to return, for example when the user asks what a teammate tried. Each entry is a creator ID (user_... or sa_..., as shown in "Created by" of earlier results), a member email, or a member name of at least 3 characters. A name that is not exactly one member's full name fails with the candidates listed, even when only one member partly matches: ask the user which one they mean instead of guessing, then retry with that email or ID. At most ${EXPERIMENT_SEARCH_CREATORS_MAX}. Scope defaults to "org" when creators are given; with "mine" it only narrows your own experiments. Keep the same creators when paging. Only valid for action "search".`
    ),
  })
  .strict()
  .superRefine((data, ctx) => {
    const allowed: readonly string[] = EXPERIMENT_ACTION_FIELDS[data.action];
    for (const field of EXPERIMENT_REQUIRED_FIELDS[data.action]) {
      if (data[field] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `"${field}" is required when action is "${data.action}".`,
        });
      }
    }
    for (const [field, value] of Object.entries(data)) {
      if (field === 'action' || value === undefined || allowed.includes(field))
        continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `"${field}" is not valid when action is "${data.action}".`,
      });
    }
  });
export type ExperimentParams = z.infer<typeof experimentCliSchema>;
export type AutomationCreateParams = z.input<
  typeof AutomationCreateToolInputSchema
>;
export type AutomationListParams = z.infer<
  typeof AutomationListToolInputSchema
>;
export type AutomationTemplatesListParams = z.infer<
  typeof AutomationTemplatesListToolInputSchema
>;
export type AutomationReadParams = z.infer<
  typeof AutomationReadToolInputSchema
>;
export type AutomationEditParams = z.infer<
  typeof AutomationEditToolInputSchema
>;
export type AutomationDeleteParams = z.infer<
  typeof AutomationDeleteToolInputSchema
>;
export type AutomationRunParams = z.infer<typeof AutomationRunToolInputSchema>;

const editChangeSchema = z.object({
  old_str: z.string().describe('The exact text to find and replace'),
  new_str: z.string().describe('The text to replace the old_str with'),
  change_all: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Whether to replace all occurrences (true) or just the first one (false). Defaults to false.'
    ),
});

const _multiEditCliSchema = z.object({
  file_path: z.string().describe('The path to the file to edit'),
  changes: z
    .array(editChangeSchema)
    .min(1)
    .describe('Array of changes to apply to the file'),
});

export type MultiEditCliParams = z.infer<typeof _multiEditCliSchema>;
export type EditChange = z.infer<typeof editChangeSchema>;
export const lsCliSchema = z.object({
  directory_path: z
    .string()
    .optional()
    .describe(
      'The absolute path to the directory to list (must be absolute, not relative). Defaults to current working directory if not provided.'
    ),
  ignorePatterns: z
    .array(z.string())
    .optional()
    .describe(
      'Array of glob patterns to ignore when listing files and directories. Example: ["node_modules/**", "*.log", ".git/**"]'
    ),
});

export type LsCliParams = z.infer<typeof lsCliSchema>;

export const directoryEntrySchema = z.object({
  name: z.string().describe('Entry name within the listed directory.'),
  type: z
    .enum(['file', 'directory', 'symlink', 'other'])
    .describe(
      'Type of the entry itself, so a symlink to a directory is "symlink".'
    ),
  size: z
    .number()
    .int()
    .describe(
      'Size in bytes from lstat, so a symlink reports the length of its target path.'
    ),
});

export const lsResultSchema = z
  .array(directoryEntrySchema)
  .describe('Directory entries sorted by name, without "." or "..".');

export const globSearchResultSchema = z
  .array(z.string())
  .describe('Absolute paths of the matched files.');

export const grepContentLineSchema = z.object({
  path: z.string().describe('Absolute path of the file holding the record.'),
  line: z
    .number()
    .int()
    .describe(
      '1-based line number; under multiline search a record can span lines and this is its first.'
    ),
  text: z.string().describe('The record text without its trailing newline.'),
  kind: z
    .enum(['match', 'context'])
    .describe(
      '"match" when the record matched the pattern, "context" when it is a surrounding line.'
    ),
});

export const grepFilePathsResultSchema = z
  .array(z.string())
  .describe('Absolute paths of the matching files, in file_paths mode.');

export const grepContentResultSchema = z
  .array(grepContentLineSchema)
  .describe('One record per matching or context line, in content mode.');

export const grepSearchResultSchema = z.union([
  grepFilePathsResultSchema,
  grepContentResultSchema,
]);

export const grepSearchCliToolSchema = z.object({
  pattern: z
    .string()
    .describe(
      'A search pattern to match in file contents. Can be a literal string or a regular expression. Supports ripgrep regex syntax.'
    ),
  path: z
    .string()
    .optional()
    .describe(
      'Absolute path to a file or directory to search in. If not specified, searches in the current working directory.'
    ),
  glob_pattern: z
    .string()
    .optional()
    .describe(
      'Glob pattern to filter files. Example: "*.js" for JavaScript files, "**/*.tsx" for React components. Maps to ripgrep --glob parameter.'
    ),
  output_mode: z
    .enum(['file_paths', 'content'])
    .optional()
    .default('file_paths')
    .describe(
      'Output format: "file_paths" returns only matching file paths, "content" returns matching lines with context. Content mode supports -A/-B/-C context, -n line numbers, head_limit.'
    ),
  case_insensitive: z
    .boolean()
    .optional()
    .default(false)
    .describe('Perform case-insensitive matching (ripgrep -i flag).'),
  type: z
    .string()
    .optional()
    .describe(
      'Ripgrep file type filter for common file types (ripgrep --type flag). Examples: "js" for JavaScript, "py" for Python, "rust" for Rust, "cpp" for C++.'
    ),
  context_before: z
    .number()
    .optional()
    .describe(
      'Number of lines to show before each match (ripgrep -B flag). Only works with output_mode="content".'
    ),
  context_after: z
    .number()
    .optional()
    .describe(
      'Number of lines to show after each match (ripgrep -A flag). Only works with output_mode="content".'
    ),
  context: z
    .number()
    .optional()
    .describe(
      'Number of lines to show before and after each match (ripgrep -C flag). Only works with output_mode="content".'
    ),
  line_numbers: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Show line numbers in output (ripgrep -n flag). Only works with output_mode="content".'
    ),
  head_limit: z
    .number()
    .optional()
    .describe(
      'Limit output to first N lines/entries. Works with both output modes.'
    ),
  multiline: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Enable multiline mode where . matches newlines and patterns can span lines (ripgrep -U --multiline-dotall).'
    ),
  fixed_string: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Treat the pattern as a literal string instead of a regular expression (ripgrep -F flag). Useful for searching special characters like ?, *, etc.'
    ),
});

export type GrepSearchCliParams = z.input<typeof grepSearchCliToolSchema>;

/** Structural input checks; the executor validates regex and date semantics. */
export const searchSessionsCliToolSchema = z
  .object({
    query: z
      .string()
      .min(MIN_SESSION_SEARCH_QUERY_LENGTH)
      .max(MAX_SESSION_SEARCH_QUERY_LENGTH)
      .describe(
        'Case-insensitive safe regex: each alternative needs 3 consecutive literal letters/digits; at most 2 quantifiers above 1. Escape syntax for literals.'
      ),
    since: z
      .string()
      .optional()
      .describe(
        'ISO date/timestamp on or after 1970-01-01; omitted or empty searches all history.'
      ),
    scope: z
      .nativeEnum(SearchSessionsScope)
      .optional()
      .describe(
        'root: interactive top-level sessions (default); all: every kind; subagent: child sessions only.'
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(DEFAULT_SESSION_SEARCH_SESSIONS)
      .optional()
      .describe(
        `Maximum sessions, 1–${DEFAULT_SESSION_SEARCH_SESSIONS}; default ${DEFAULT_SESSION_SEARCH_SESSIONS}.`
      ),
    session_id: z
      .string()
      .uuid()
      .optional()
      .describe(
        'Restrict to this ancestor session and its descendants, ANDed with scope.'
      ),
  })
  .strict();

/** Sanitized compact text returned by SearchSessions. */
export const searchSessionsResultSchema = z.string();

const AGENT_RISK_GUIDANCE = getExecuteRiskGuidance(ExecuteRiskAudience.Agent);
const RISK_LEVEL_DESCRIPTION = [
  `REQUIRED: Choose the appropriate risk level for this command. ${AGENT_RISK_GUIDANCE.consequences}`,
  AGENT_RISK_GUIDANCE.judgment.join(' '),
  AGENT_RISK_GUIDANCE.shellSyntax.join(' '),
  renderExecuteRiskLevels(getExecuteRiskCriteria(ExecuteRiskAudience.Agent)),
].join('\n\n');

const executeCliSchema = z.object({
  summary: z
    .string()
    .trim()
    .regex(
      TOOL_CALL_SUMMARY_PATTERN,
      'summary must be Sentence cased and 3-8 words long'
    )
    .describe(
      `REQUIRED: A Sentence cased summary of what the command is about, 3-8 words long.

Examples:
- "Print out numbers 1-100"
- "Run the dev server"
- "Remove legacy folders"
- "Clean up lint statements in recent files"`
    ),
  command: z.string().describe('The command to execute'),
  timeout: z
    .number()
    .optional()
    .default(60)
    .describe('Timeout in seconds (default: 60)'),
  riskLevelReason: z.string().default('High risk command'),
  riskLevel: z
    .nativeEnum(RiskLevel)
    .default(RiskLevel.HIGH)
    .describe(RISK_LEVEL_DESCRIPTION),
});

export type ExecuteCliParams = z.infer<typeof executeCliSchema>;

export const executeCliWithBackgroundSchema = executeCliSchema.extend({
  fireAndForget: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Run command in background without waiting for completion. After start, note the printed PID and temp log path, run `sleep <seconds>` and Read that file to inspect output, and stop the process later with `kill <pid>`.'
    ),
});

/**
 * Execute fields that only label the call or feed confirmation, which treats
 * an invalid risk level as HIGH. Input validation skips them, so a malformed
 * value never costs the model a turn.
 */
export const EXECUTE_LENIENT_INPUT_KEYS = [
  'summary',
  'riskLevelReason',
  'riskLevel',
] as const satisfies readonly (keyof ExecuteCliParams)[];

type ExecuteLenientInputKey = (typeof EXECUTE_LENIENT_INPUT_KEYS)[number];

/** The Execute input as validated: the lenient fields may hold anything. */
export type ExecuteCliWithBackgroundParams = Omit<
  z.input<typeof executeCliWithBackgroundSchema>,
  ExecuteLenientInputKey
> &
  Partial<Record<ExecuteLenientInputKey, unknown>>;

/**
 * LLM-facing variant of {@link executeCliWithBackgroundSchema}: the risk
 * riskLevel carries no zod default, so it lands in the JSON schema `required`
 * array. The runtime schema retains legacy reason parsing for old tool calls.
 */
export const executeCliWithBackgroundLlmSchema = executeCliWithBackgroundSchema
  .omit({ riskLevelReason: true })
  .extend({
    riskLevel: z.nativeEnum(RiskLevel).describe(RISK_LEVEL_DESCRIPTION),
  });

/**
 * Keys of the model's risk params, for the pre-execution presence check.
 */
export const EXECUTE_RISK_PARAM_KEYS = [
  'riskLevel',
] as const satisfies readonly (keyof ExecuteCliParams)[];

// Reduced Execute schema for sessions where risk gating can never fire
// (skip-permissions): riskLevel is never consumed, so it
// is dropped to save schema + output tokens. summary is kept because it
// still powers the UI/transcript label.
const executeCliMinimalWithBackgroundSchema =
  executeCliWithBackgroundSchema.omit({
    riskLevelReason: true,
    riskLevel: true,
  });

// LLM input schema without the risk-gating fields, swapped in by the tool
// registry when those fields are inert (see generateToolsFromRegistry).
export const executeCliMinimalInputJsonSchema = zodToJsonSchema(
  executeCliMinimalWithBackgroundSchema
) as InputJSONSchema;

export const editCliSchema = z.object({
  file_path: z.string().describe('The path to the file to edit'),
  old_str: z
    .string()
    .describe('The exact text to find and replace in the file'),
  new_str: z.string().describe('The text to replace the old_str with'),
  change_all: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Whether to replace all occurrences (true) or just the first one (false). Defaults to false.'
    ),
});

export type EditCliParams = z.input<typeof editCliSchema>;
export const createCliSchema = z.object({
  file_path: z.string().describe('The path to the file for the new file.'),
  content: z.string().describe('The content to write to the file'),
});

export type CreateCliParams = z.infer<typeof createCliSchema>;

// ---------------------------------------------------------------------------
// Apply Patch (CLI) schema
// ---------------------------------------------------------------------------

export const applyPatchCliSchema = z.object({
  input: z
    .string()
    .describe('The apply_patch command that you wish to execute.'),
});

export type ApplyPatchCliParams = z.infer<typeof applyPatchCliSchema>;

// ---------------------------------------------------------------------------
// AskUser schema
// ---------------------------------------------------------------------------

export const askUserSchema = z
  .object({
    questionnaire: z
      .string()
      .describe(
        `A plain-text questionnaire to ask the user. Use this format (no headers or code fences):\n\n` +
          `1. [question] Which features do you want to enable? (multi)\n` +
          `[topic] Features\n` +
          `[option] Auth handling\n` +
          `[option] Login Page\n\n` +
          `2. [question] Which library should we use for date formatting?\n` +
          `[topic] Library\n` +
          `[option] Library ABC\n` +
          `[option] Library BlaBla\n\n` +
          `Notes:\n` +
          `- 1-4 questions\n` +
          `- 2-4 options per question\n` +
          `- [topic] is a short label for the UI navigation bar; multi-word topics will be normalized (e.g., "My Topic" → "My-Topic")\n` +
          `- Decide per question whether the user may select multiple options; end the [question] line with (multi) to allow it ("select all that apply" style). Omit (multi) for single-choice questions. Single and multi questions can be mixed in one call.\n` +
          `- Do NOT include an 'Own answer' option; the UI provides it automatically\n` +
          `- Keep option labels short; for single-choice questions they must be mutually exclusive, for (multi) questions they may be combinable\n`
      ),
  })
  .strict();

export type AskUserToolInput = z.infer<typeof askUserSchema>;

// ---------------------------------------------------------------------------
// ProposeWorkstream schema
// ---------------------------------------------------------------------------

export const proposeWorkstreamSchema = z
  .object({
    proposal: SoftwareFactoryWorkstreamProposalSchema.describe(
      'The researched, editable Software Factory workstream proposal. Keep requestId from the creation kickoff and sessionId from this session.'
    ),
  })
  .strict();

export type ProposeWorkstreamToolInput = z.infer<
  typeof proposeWorkstreamSchema
>;

export const toolSearchSchema = z.object({
  query: z
    .string()
    .describe(
      'Query to load deferred tool schemas. Either "select:<name>[,<name>...]" with exact names from the "Deferred tools:" system reminder, or keywords (e.g. "linear issue"; prefix a term with "+" to require it in the tool name, e.g. "+slack send") that match words in tool names and auto-load the best matches.'
    ),
  max_results: z
    .number()
    .int()
    .positive()
    .nullish()
    .describe(
      'Maximum number of tools to auto-load for a keyword query (default 5). Ignored for "select:" queries.'
    ),
});

export type ToolSearchParams = z.infer<typeof toolSearchSchema>;

export const sessionModelUpgradeCliSchema = z
  .object({})
  .describe('No input parameters.');

export type SessionModelUpgradeCliParams = z.infer<
  typeof sessionModelUpgradeCliSchema
>;

export const sessionModelUpgradeOutputSchema = z
  .string()
  .describe('A status message describing the session model change result.');
