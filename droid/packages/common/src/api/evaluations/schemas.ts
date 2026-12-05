import { z } from 'zod';

import {
  DatasetParamsSchema,
  DatasetRefQuerySchema,
  FactoryDatasetRefSchema,
} from '../datasets/schemas';
import {
  MAX_EVAL_TASK_CONCURRENCY,
  MAX_EVAL_TRIALS_PER_TASK,
} from './constants';

/** Run ID of a platform eval run, which has a Prem `eval_runs` row. */
export const PlatformEvalRunIdSchema = z.string().uuid();

/**
 * Platform runs use UUIDs; legacy launchers also persist named run IDs.
 * Tenancy travels out-of-band and is never derived from this id.
 */
export const EvalRunIdSchema = PlatformEvalRunIdSchema.brand<'EvalRunId'>().or(
  z.string().min(1)
);

/**
 * Body of the Factory-internal org-dataset-source mint. The run id scopes the
 * credentials the backend hands back.
 */
export const OrgDatasetSourceRequestSchema = DatasetParamsSchema.merge(
  DatasetRefQuerySchema
).extend({
  evalRunId: EvalRunIdSchema,
});

/** A task verification's outputs, as a base64 gzipped tar, once its runner exits. */
export const TaskVerificationStatusSchema = z.discriminatedUnion('finished', [
  z.object({ finished: z.literal(false) }),
  z.object({ finished: z.literal(true), archive: z.string() }),
]);

/** Task concurrency accepted by launch requests and saved presets. */
export const EvaluationTaskConcurrencySchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_EVAL_TASK_CONCURRENCY);

/** Trials per task accepted by launch requests. */
export const EvaluationTrialCountSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_EVAL_TRIALS_PER_TASK);

/**
 * A run's place in a benchmark round. A `rerun` supplies results that run
 * `replaces` lost (a trial, or an earlier rerun); a `gpu_lane` supplies
 * tasks its parent run `replaces` skipped. Which tasks is the run's own task
 * selection, so one rerun can replace several tasks of a run.
 */
// Lowercased, so `replaces` matches the run id Prem returns for that run.
const ReplacedEvalRunIdSchema = PlatformEvalRunIdSchema.toLowerCase();

export const EvalRunLineageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('trial') }),
  z.object({ role: z.literal('rerun'), replaces: ReplacedEvalRunIdSchema }),
  z.object({ role: z.literal('gpu_lane'), replaces: ReplacedEvalRunIdSchema }),
]);

/** Why a run ended in `error`, recorded by its runner or by the server. */
export const EvalRunTerminalReasonSchema = z.enum([
  'runner_disk_full',
  'dispatch_failed',
  'runner_lost',
  'preparation_failed',
  'execution_failed',
  'agent_never_ran',
]);

/**
 * Body of the Factory-internal eval run status write, through which the eval
 * orchestrator records the runs it launches itself. The org and submitter come
 * from the caller, never from the body.
 */
export const InternalEvalRunStatusRequestSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('dispatched'),
      /** The dataset reference the run resolved, `[factory:]<name>[@<ref>]`. */
      dataset: FactoryDatasetRefSchema,
      datasetDigest: z.string().nullable(),
      runnerImage: z.string().min(1),
      taskConcurrency: z.number().int().positive(),
      nTrials: EvaluationTrialCountSchema,
      /** The submitter's name for the run; a round is a shared label prefix. */
      runLabel: z.string().min(1).max(256).optional(),
      lineage: EvalRunLineageSchema.optional(),
    }),
    z.object({
      status: z.literal('error'),
      terminalReason: EvalRunTerminalReasonSchema.optional().catch(undefined),
    }),
  ]
);

/**
 * Factory Droid, optionally pinned to a full CLI version: a release, or a
 * `-build<n>` snapshot, whichever the environment serves. The only agent the
 * platform accepts; competitor harnesses are rejected at the schema boundary.
 */
export const DroidAgentSchema = z
  .string()
  .regex(/^droid(?:@[0-9]+\.[0-9]+\.[0-9]+(?:-build[0-9]+)?)?$/);

/** Immutable skill selection, shared by presets, submissions and run manifests. */
export const EvaluationSkillSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(128),
  description: z.string().max(4096),
  marketplace: z.string().min(1).max(256),
  plugin: z.string().min(1).max(256),
  path: z.string().min(1).max(512),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
});

export const EvaluationSkillsSchema = z
  .array(EvaluationSkillSchema)
  .max(16)
  .refine(
    (skills) =>
      new Set(skills.map((skill) => skill.name)).size === skills.length,
    'Selected skills must have distinct names.'
  );

/** One trial behind a task score, as `DatasetTaskScoresResponseSchema` lists it. */
const DatasetTaskScoreTrialSchema = z.object({
  evalRunId: PlatformEvalRunIdSchema,
  trialName: z.string(),
  runStartedAt: z.string(),
  reward: z.number().nullable(),
  exceptionType: z.string().nullable(),
});

/**
 * Task content scores grouped by the configuration that produced them.
 * `latestRun` and `recentTrials` are absent from a Prem that predates them.
 */
export const DatasetTaskScoresResponseSchema = z.object({
  scores: z.array(
    z.object({
      model: z.string().nullable(),
      reasoningEffort: z.string().nullable(),
      agentName: z.string().nullable(),
      agentVersion: z.string().nullable(),
      agentBinarySha256: z.string().nullable(),
      skills: z.array(EvaluationSkillSchema).nullable(),
      trials: z.number(),
      scoredTrials: z.number(),
      meanReward: z.number().nullable(),
      /**
       * The same counts over every trial of the configuration's latest run
       * (latest `runStartedAt`, then highest run id), however many it has.
       */
      latestRun: z
        .object({
          trials: z.number().int().nonnegative(),
          scoredTrials: z.number().int().nonnegative(),
          meanReward: z.number().nullable(),
        })
        .optional(),
      /**
       * The newest trials, newest run first; `trials` counts them all.
       * `runStartedAt` is UTC ISO 8601 with milliseconds.
       */
      recentTrials: z.array(DatasetTaskScoreTrialSchema).optional(),
    })
  ),
});

/** A file path relative to one skill directory that hosted staging can write. */
export const EvaluationSkillFilePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.includes('\\') &&
      !value.includes('\0') &&
      value
        .split('/')
        .every((part) => part !== '' && part !== '.' && part !== '..'),
    'Skill files require contained relative paths.'
  );

/** File bytes travel only through private staging. */
const EvaluationSkillFileSchema = z
  .object({
    path: EvaluationSkillFilePathSchema,
    content: z
      .string()
      .max(1_400_000)
      .refine(
        (value) =>
          value.length % 4 === 0 &&
          /^[A-Za-z0-9+/]*={0,2}$/.test(value) &&
          btoa(atob(value)) === value,
        'Skill contents must be canonical base64.'
      ),
    executable: z.boolean(),
  })
  .strict();

export const EvaluationSkillBundleSchema = z
  .object({
    skill: EvaluationSkillSchema,
    files: z.array(EvaluationSkillFileSchema).min(1).max(256),
  })
  .strict()
  .refine(
    ({ files }) =>
      files.some((file) => file.path === 'SKILL.md') &&
      new Set(files.map((file) => file.path)).size === files.length,
    'A skill bundle requires SKILL.md and unique file paths.'
  );

export const EvaluationSkillBundlesSchema = z
  .array(EvaluationSkillBundleSchema)
  .max(16)
  .refine(
    (bundles) =>
      new Set(bundles.map(({ skill }) => skill.name)).size === bundles.length &&
      bundles.reduce(
        (size, bundle) =>
          size +
          bundle.files.reduce((total, file) => total + file.content.length, 0),
        0
      ) <= 4_000_000,
    'Skill selections require distinct names and at most 4 MB of encoded files.'
  );

/** Lifecycle values the eval pipeline writes to `eval_runs.status`. */
export const EvalRunStatusSchema = z.enum([
  'dispatched',
  'running',
  'finished',
  'error',
  'cancelled',
]);
