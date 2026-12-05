import type { EvalRunStatus } from './types';

/**
 * Most concurrent tasks a launch request may ask for, and the highest value
 * either org limit below accepts. The org limits are enforced at launch.
 * Mirrors `MAX_EVAL_TASK_CONCURRENCY` in `factory_harness_common.constants`.
 */
export const MAX_EVAL_TASK_CONCURRENCY = 100;

/** Most runs one cohort of an eval comparison may name. */
export const MAX_EVAL_COHORT_RUNS = 50;

/** Trials per task a run may report. */
export const MAX_EVAL_TRIALS_PER_TASK = 20;

/** Most trials a task score lists for one configuration. */
export const MAX_DATASET_TASK_SCORE_TRIALS = 20;

/** Org default for `evaluationsMaxConcurrentTasksPerRun`. */
export const DEFAULT_EVAL_RUN_TASK_CONCURRENCY_LIMIT = 30;

/** Org default for `evaluationsMaxConcurrentTasksPerUser`. */
export const DEFAULT_EVAL_USER_TASK_CONCURRENCY_LIMIT = 90;

/** The `evaluationsMaxEstimatedRunCredits` Enterprise Controls proposes when an admin turns the limit on. */
export const DEFAULT_EVAL_RUN_CREDIT_LIMIT = 500_000_000;

/** Mirrors `EVAL_RUN_MAX_AGE` in `factory_harness_common.constants`. */
export const EVAL_RUN_MAX_AGE_MS = 23.5 * 60 * 60 * 1000;

export const TERMINAL_EVAL_RUN_STATUSES: readonly string[] = [
  'finished',
  'error',
  'cancelled',
] satisfies EvalRunStatus[];
