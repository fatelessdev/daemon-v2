import { z } from 'zod';

import { MAX_EVAL_TASK_CONCURRENCY } from './constants';
import { DatasetVersionParamsSchema } from '../datasets/schemas';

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
 * Body of the Factory-internal org-dataset-source mint. `name` and
 * `version` are the two halves of a `<name>@<version>` ref, and the run id
 * scopes the credentials the backend hands back.
 */
export const OrgDatasetSourceRequestSchema = DatasetVersionParamsSchema.extend({
  evalRunId: EvalRunIdSchema,
}).strict();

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

/**
 * A run's place in a benchmark round. A `rerun` supplies results that run
 * `replaces` lost (a trial, or an earlier rerun); a `gpu_lane` supplies
 * tasks its parent run `replaces` skipped. Which tasks is the run's own task
 * selection, so one rerun can replace several tasks of a run.
 */
export const EvalRunLineageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('trial') }),
  z.object({ role: z.literal('rerun'), replaces: PlatformEvalRunIdSchema }),
  z.object({ role: z.literal('gpu_lane'), replaces: PlatformEvalRunIdSchema }),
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
      dataset: z.string().regex(/^[^@]+@.+$/),
      datasetDigest: z.string().nullable(),
      runnerImage: z.string().min(1),
      taskConcurrency: z.number().int().positive(),
      /** The submitter's name for the run; a round is a shared label prefix. */
      runLabel: z.string().min(1).max(256).optional(),
      lineage: EvalRunLineageSchema.optional(),
    }),
    z.object({ status: z.literal('error') }),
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

/** Paths are relative to one skill directory; file bytes travel only through private staging. */
const EvaluationSkillFileSchema = z
  .object({
    path: z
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
      ),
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

/** Actionable terminal reasons reported by the eval runner. */
export const EvalRunTerminalReasonSchema = z.enum(['runner_disk_full']);

/** Lifecycle values the eval pipeline writes to `eval_runs.status`. */
export const EvalRunStatusSchema = z.enum([
  'dispatched',
  'running',
  'finished',
  'error',
  'cancelled',
]);
