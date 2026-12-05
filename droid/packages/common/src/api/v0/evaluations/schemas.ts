import { z } from 'zod';

import { FactoryDroidMessageSchema } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  UnknownKindVariantSchema,
  unknownKindVariant,
  withUnknownVariant,
} from '@factory/droid-sdk-core/protocol/shared';

import { SessionSettingsSchema } from '../../../session/settings/schema';
import { SESSION_TAG_SUBAGENT } from '../../../session/tags/constants';
import {
  DATASET_SHA256_DIGEST_PATTERN,
  DATASET_TASK_NAME_MAX_LENGTH,
} from '../../datasets/constants';
import {
  DatasetTaskRefSchema,
  DatasetVersionRefTextSchema,
} from '../../datasets/schemas';
import { MAX_EVAL_COHORT_RUNS } from '../../evaluations/constants';
import {
  DroidAgentSchema,
  EvalRunLineageSchema,
  EvalRunStatusSchema,
  EvalRunIdSchema,
  EvalRunTerminalReasonSchema,
  EvaluationTaskConcurrencySchema,
  EvaluationTrialCountSchema,
  EvaluationSkillSchema,
  EvaluationSkillBundlesSchema,
  EvaluationSkillsSchema,
  InternalEvalRunStatusRequestSchema,
  PlatformEvalRunIdSchema,
} from '../../evaluations/schemas';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '../pagination/schemas';
import { EvaluationRunSortField, EvaluationSortDirection } from './enums';

/**
 * Readers strip unknown keys (docs/api-compatibility.md): released clients
 * accept additive response fields, and a newer client's request field is
 * ignored rather than rejected.
 */

/** Extra `droid exec` flags a run appends after its launch-time model flags. */
export const EvaluationExtraDroidCliFlagsInputSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(4_096)
      .refine(
        (flag) =>
          !/^(?:--model(?:=|$)|--reasoning-effort(?:=|$)|-[mr])/.test(flag),
        'Model and reasoning effort are selected at launch.'
      )
  )
  .max(64)
  .default([]);
const EvaluationPresetDatasetSchema = z.object({
  /**
   * A dataset reference. Saving pins it to the snapshot it selects, so a
   * saved preset holds `factory:<name>@sha256:<digest>`.
   */
  dataset: z.string().min(1).max(512),
  /** Absent means every task in the dataset. */
  taskNames: z.array(DatasetTaskRefSchema).min(1).max(10_000).optional(),
});
/** Reusable eval run configuration; model settings and Droid CLI flags are supplied at launch. */
export const EvaluationPresetInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** Each dataset launches its own run. */
  datasets: z.array(EvaluationPresetDatasetSchema).min(1).max(30),
  skills: EvaluationSkillsSchema.default([]),
  /** Markdown guidance for whoever runs the preset: task overview, quirks, what to watch. */
  notes: z.string().trim().min(1).max(10_000).optional(),
});

export const EvaluationPresetIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const EvaluationPresetParamsSchema = z
  .object({
    presetId: EvaluationPresetIdSchema,
  })
  .strict();
export const EvaluationPresetSchema = EvaluationPresetInputSchema.extend({
  // Readers must accept datasets, tasks and notes saved under future limits.
  datasets: z
    .array(
      EvaluationPresetDatasetSchema.extend({
        taskNames: z.array(z.string()).optional(),
      }).strip()
    )
    .min(1),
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
  /** `[factory:]<name>[@<tag>|@sha256:<digest>]`; without `@<ref>`, `latest`. */
  dataset: z.string().min(1).max(512),
  runLabel: InternalEvalRunStatusRequestSchema.options[0].shape.runLabel,
  /** The preset the run starts from, recorded on the run so the runs list can filter by it. */
  presetId: EvaluationPresetIdSchema.optional(),
  /**
   * Trials to report per task; defaults to 1. Trials an earlier run of the
   * same configuration produced count, so only the gap is launched.
   */
  nTrials: EvaluationTrialCountSchema.optional(),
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
  /** Concurrent tasks per run, up to the organization's per-run limit; defaults to 1. */
  taskConcurrency: EvaluationTaskConcurrencySchema.optional(),
  /** Env for every task sandbox, like Harbor's `--env`; Compose files interpolate it. */
  env: z.record(z.string()).optional(),
  /**
   * Verifier-only env (e.g. LLM judge credentials), passed only to Harbor's
   * verifier phase and never recorded on the run. Harbor detects secrets in
   * serialized metadata by key name (`KEY`, `SECRET`, `TOKEN`, `PASSWORD`,
   * `CREDENTIAL`, `AUTH`). Tasks whose verifier uses secrets should set
   * `environment_mode = "separate"` in `task.toml`.
   */
  verifierEnv: z.record(z.string()).optional(),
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

/** The messages of a trial's Droid session file, in file order. */
export const EvaluationArtifactTranscriptResponseSchema = z
  .object({ messages: z.array(FactoryDroidMessageSchema) })
  .strip();

/**
 * A reported run. Nullable fields were not recorded (yet). `dataset` is the
 * dataset name, `datasetTag` the tag the run selected it by, and
 * `datasetDigest` the snapshot it resolved to.
 */
export const EvaluationStatusResponseSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
    startedAt: z.string().min(1),
    dataset: z.string().nullable(),
    /** Null when the run selected a digest. */
    datasetTag: z.string().nullable(),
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
    /** Listed runs only: Factory credits its reported trials used; absent when none reported any. */
    factoryCredits: z.number().optional(),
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
    /** The preset the run started from; absent when none was recorded. */
    presetId: z.string().optional(),
    /** Trials the run reports per task; absent on runs that ran one. */
    nTrials: z.number().int().positive().optional(),
    /** The run's place in a benchmark round; absent when none was recorded or its role is unknown. */
    lineage: EvalRunLineageSchema.optional().catch(undefined),
    /** Why an errored run ended; absent when not recorded or not known to this client. */
    terminalReason: EvalRunTerminalReasonSchema.optional().catch(undefined),
  })
  .strip();

/**
 * Comma-separated values, in one parameter or repeated ones. The array input
 * also keeps the route framework's query typing satisfiable, as in
 * ListExecutionTemplateBuildStatusesQuerySchema.
 */
const CommaSeparatedValuesSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => [value].flat().flatMap((each) => each.split(',')));

/** Exact values; an empty value matches runs that did not record the field. */
const FilterValuesSchema = CommaSeparatedValuesSchema.optional();

export const EvaluationRunFilterQuerySchema = z
  .object({
    dataset: FilterValuesSchema.describe('Only list runs of these datasets'),
    model: FilterValuesSchema.describe('Only list runs of these models'),
    submittedBy: FilterValuesSchema.describe(
      'Only list runs submitted by these principal ids'
    ),
    status: FilterValuesSchema.describe('Only list runs in these statuses'),
    preset: FilterValuesSchema.describe(
      'Only list runs started from these preset ids'
    ),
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
        'Case-insensitive substring match on run id, dataset, model, or submitter'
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
    /**
     * Display name; submitter ids resolve to emails, or to the agent profile's
     * label for a profile's account, preset ids to names, and other fields
     * repeat the value.
     */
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
    preset: z.array(EvaluationRunFacetSchema),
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
    /**
     * The run that produced the trial, which owns its artifacts: this run, or
     * an earlier run of the same configuration whose trial it reuses.
     */
    evalRunId: EvalRunIdSchema,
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
    /** Model calls the agent made, its subagents' included. */
    agentSubturns: z.number().int().nullable().default(null),
    agentToolCalls: z.number().int().nullable(),
    ttftMs: z.number().nullable(),
    agentCpuSeconds: z.number().nullable(),
    agentPeakMemoryBytes: z.number().int().nullable(),
    /**
     * The trial failed before its agent ran or on a harness configuration
     * error, so it measured nothing and does not count toward the run's
     * trials.
     */
    infraError: z.boolean(),
    /** The agent version the trial ran, as the agent reported it. */
    agentVersion: z.string().nullable().default(null),
    testsTotal: z.number().int().nullable(),
    testsPassed: z.number().int().nullable(),
    testsFailed: z.number().int().nullable(),
    testsSkipped: z.number().int().nullable(),
  })
  .strip();

const EvaluationUsageTotalSchema = z
  .object({
    /** Sum over the trials that reported the value; null when none did. */
    total: z.number().nullable(),
    reportingTrials: z.number().int().nonnegative(),
  })
  .strip();

/** A trial the runner reports as started and not yet finished. */
export const EvaluationRunningTrialSchema = z
  .object({
    taskName: z.string().min(1),
    startedAt: z.string().min(1),
  })
  .strip();

/**
 * Progress of a run, computed by the server. Reported trials are finished.
 * `pending` counts selected tasks with fewer reported trials than the run's
 * trial count; while the run is active they are `running` or `queued`, and
 * once it has ended they never reported. Null means not recorded: older
 * runners report neither in-flight trials nor task names, and a task list too
 * large to store is only counted.
 */
export const EvaluationRunSummarySchema = z
  .object({
    outcomes: z
      .object({
        selectedTasks: z.number().int().nonnegative().nullable(),
        reportedTrials: z.number().int().nonnegative(),
        passed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        errored: z.number().int().nonnegative(),
        unscored: z.number().int().nonnegative(),
        pending: z.number().int().nonnegative().nullable(),
        running: z.number().int().nonnegative().nullable(),
        queued: z.number().int().nonnegative().nullable(),
      })
      .strip(),
    /** Selected task names with no reported trial and not running, first 20. */
    queuedTasks: z.array(z.string()).nullable(),
    runningTrials: z.array(EvaluationRunningTrialSchema).nullable(),
    usage: z
      .object({
        inputTokens: EvaluationUsageTotalSchema,
        cacheReadTokens: EvaluationUsageTotalSchema,
        cacheWriteTokens: EvaluationUsageTotalSchema,
        outputTokens: EvaluationUsageTotalSchema,
        thinkingTokens: EvaluationUsageTotalSchema,
        factoryCredits: EvaluationUsageTotalSchema,
        agentDurationMs: EvaluationUsageTotalSchema,
      })
      .strip(),
  })
  .strip();

export const EvaluationTrialsResponseSchema = z
  .object({
    evalRunId: EvalRunIdSchema,
    trials: z.array(EvaluationTrialSchema),
    /** Absent from servers that predate it. */
    summary: EvaluationRunSummarySchema.optional(),
  })
  .strip();

/** Lowercased, so each id matches the run id Prem returns for it. */
const EvaluationCohortRunIdsSchema = CommaSeparatedValuesSchema.pipe(
  z
    .array(PlatformEvalRunIdSchema.toLowerCase())
    .min(1)
    .max(MAX_EVAL_COHORT_RUNS)
);

export const EvaluationComparisonQuerySchema = z
  .object({
    baseline: EvaluationCohortRunIdsSchema.describe(
      'Run ids of the baseline cohort, comma-separated or repeated'
    ),
    candidate: EvaluationCohortRunIdsSchema.describe(
      'Run ids of the candidate cohort, comma-separated or repeated'
    ),
  })
  .refine(
    ({ baseline, candidate }) =>
      new Set([...baseline, ...candidate]).size ===
      baseline.length + candidate.length,
    'Each run may appear only once, in one cohort.'
  );

/**
 * One cohort's results on one task. Every measured trial the cohort's runs
 * report counts once, even when several runs of one configuration report the
 * same pooled trial. A trial is measured when its agent ran: it raised
 * nothing, or raised after its agent started and not for a harness
 * configuration error such as an unknown model. A measured trial is scored on
 * its reward, a missing reward counting as 0. `lost` and `pending` count
 * chains: a run with no lineage or a `trial` run, together with the reruns
 * and GPU lanes that replace it, transitively, each counting toward the tasks
 * it attempted or selected.
 */
export const EvaluationCohortTaskResultSchema = z
  .object({
    /** Measured trials that reached reward 1. */
    passed: z.number().int().nonnegative(),
    /** Measured trials that scored below 1, or recorded no reward. */
    failed: z.number().int().nonnegative(),
    /**
     * Chains whose runs all ended without a measured trial of the task. A run
     * that stored no task selection (a very large one) counts only the tasks
     * it reported.
     */
    lost: z.number().int().nonnegative(),
    /** Chains with no measured trial of the task yet and a run not ended. */
    pending: z.number().int().nonnegative(),
    /** Mean Factory credits of the passing trials that reported them; null when none did. */
    passCreditsMean: z.number().nullable(),
    /** Mean agent time in milliseconds of the passing trials that reported it; null when none did. */
    passAgentDurationMsMean: z.number().nullable(),
  })
  .strip();

/**
 * Two cohorts of runs of one dataset, compared task by task. A task is paired
 * when both cohorts have a measured trial of it and all those trials ran the
 * same task digest; a cohort's pass rate on it is
 * `passed / (passed + failed)`.
 */
export const EvaluationComparisonResponseSchema = z
  .object({
    dataset: z.string(),
    /** Requested runs that have not ended; their tasks' results may still change. */
    pendingEvalRunIds: z.array(EvalRunIdSchema),
    /** Totals over the paired tasks; null when no task is paired. */
    summary: z
      .object({
        /** Mean baseline pass rate over the paired tasks. */
        baselineAccuracy: z.number(),
        /** Mean candidate pass rate over the paired tasks. */
        candidateAccuracy: z.number(),
        /**
         * 95% paired bootstrap interval of the mean per-task pass rate
         * difference, candidate minus baseline. Resampled from a fixed
         * seed, so the same results always yield the same interval.
         */
        accuracyDeltaCi95: z
          .object({ low: z.number(), high: z.number() })
          .strip(),
        /**
         * Candidate over baseline `passCreditsMean`, each summed over the
         * paired tasks where both cohorts report it; null when no task does
         * or the baseline sum is zero. 1.2 means the candidate's passes cost
         * 20% more.
         */
        creditsRatio: z.number().nullable(),
        /** `creditsRatio` for `passAgentDurationMsMean`. */
        agentDurationRatio: z.number().nullable(),
      })
      .strip()
      .nullable(),
    /** Every task a chain of either cohort attempted or selected, in name order. */
    tasks: z.array(
      z
        .object({
          taskName: z.string(),
          /**
           * The cohorts' deciding trials ran different task digests, so the
           * task is not paired.
           */
          digestMismatch: z.boolean(),
          baseline: EvaluationCohortTaskResultSchema,
          candidate: EvaluationCohortTaskResultSchema,
        })
        .strip()
    ),
  })
  .strip();

const KnownEvaluationComparisonOutcomeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('compared'),
      comparison: EvaluationComparisonResponseSchema,
    })
    .strip(),
  /** A requested run is unreported, hidden from the caller, or another org's. */
  z
    .object({ kind: z.literal('runNotFound'), evalRunId: EvalRunIdSchema })
    .strip(),
  /** The requested runs span datasets. */
  z.object({ kind: z.literal('mixedDatasets') }).strip(),
  /**
   * A rerun or GPU lane whose lineage does not lead to a run of its own
   * cohort with no lineage or a `trial` one.
   */
  z
    .object({
      kind: z.literal('replacedRunOutsideCohort'),
      evalRunId: EvalRunIdSchema,
    })
    .strip(),
]);

/**
 * A comparison, or why the requested cohorts cannot be compared, as Prem
 * answers the backend; `unknown` for an outcome a newer Prem added
 * (`docs/api-compatibility.md`). The API answers each refusal with an error.
 */
export const EvaluationComparisonOutcomeSchema = withUnknownVariant(
  KnownEvaluationComparisonOutcomeSchema,
  UnknownKindVariantSchema,
  unknownKindVariant
);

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
  task: z
    .string()
    .min(1)
    .max(DATASET_TASK_NAME_MAX_LENGTH)
    .optional()
    .catch(undefined),
  trial: z.string().min(1).optional().catch(undefined),
  /** The tag or `sha256:` snapshot a dataset page shows; absent shows `latest`. */
  version: DatasetVersionRefTextSchema.optional().catch(undefined),
  /** The preset a new run starts from, or the runs list opens filtered by. */
  preset: z.string().min(1).optional().catch(undefined),
  runLabelPrefix: CreateEvaluationRequestSchema.shape.runLabel.catch(undefined),
});
