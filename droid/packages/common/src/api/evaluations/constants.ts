import type { EvalRunStatus } from './types';

/** Mirrors `MAX_EVAL_TASK_CONCURRENCY` in `factory_harness_common.constants`. */
export const MAX_EVAL_TASK_CONCURRENCY = 30;

/** Mirrors `EVAL_RUN_MAX_AGE` in `factory_harness_common.constants`. */
export const EVAL_RUN_MAX_AGE_MS = 23.5 * 60 * 60 * 1000;

export const TERMINAL_EVAL_RUN_STATUSES: readonly string[] = [
  'finished',
  'error',
  'cancelled',
] satisfies EvalRunStatus[];
