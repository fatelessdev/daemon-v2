import { mean } from '../stats';
import { isTerminalEvalRun, isUnmeasuredEvalTrial } from './utils';

import type { EvaluationCohortTrial } from './types';
import type {
  EvalRunLineage,
  EvalRunStatus,
} from '@factory/common/api/evaluations';
import type {
  EvaluationCohortTaskResult,
  EvaluationComparisonOutcome,
  EvaluationComparisonResponse,
} from '@factory/common/api/v0/evaluations';

/** A stored run, with every trial it reports, its own or reused. */
type CohortRun = {
  evalRunId: string;
  dataset: string;
  status: EvalRunStatus;
  finishedAt: string | null;
  lineage?: EvalRunLineage;
  /** Selected task names; absent until the runner reports them. */
  selectedTasks?: readonly string[];
  trials: readonly EvaluationCohortTrial[];
};

/** One cohort on one task: its distinct measured trials and its chains without one. */
type TaskTally = {
  passes: EvaluationCohortTrial[];
  failed: number;
  lost: number;
  pending: number;
  /** Task digests the measured trials recorded. */
  digests: Set<string>;
};

const BOOTSTRAP_RESAMPLES = 2000;
/** Resamples beyond each end of the 95% interval: 2.5% of them. */
const BOOTSTRAP_TAIL = BOOTSTRAP_RESAMPLES / 40;

/**
 * The cohort's runs by chain. A run with no lineage or a `trial` one roots a
 * chain; every other run joins the chain of the run it replaces. A rerun or
 * GPU lane whose lineage leaves the cohort, or loops, joins none, and the
 * first such run is returned instead.
 */
function groupChains(
  runs: readonly CohortRun[]
): { chains: CohortRun[][] } | { outsideCohort: string } {
  const byId = new Map(runs.map((run) => [run.evalRunId, run]));
  const chains = new Map<string, CohortRun[]>();
  for (const run of runs) {
    let current: CohortRun | undefined = run;
    let root: CohortRun | undefined;
    // A chain holds each run at most once, so more steps than runs loop.
    for (let step = 0; current && step < runs.length; step++) {
      const { lineage } = current;
      if (!lineage || lineage.role === 'trial') {
        root = current;
        break;
      }
      current = byId.get(lineage.replaces);
    }
    if (!root) return { outsideCohort: run.evalRunId };
    const chain = chains.get(root.evalRunId);
    if (chain) chain.push(run);
    else chains.set(root.evalRunId, [run]);
  }
  return { chains: [...chains.values()] };
}

function emptyTally(): TaskTally {
  return { passes: [], failed: 0, lost: 0, pending: 0, digests: new Set() };
}

/**
 * Each task a cohort's chains attempted or selected. Every measured trial
 * scores once, however many of the cohort's runs report it: runs of one
 * configuration share their pool's trials. A chain with no measured trial of
 * a task holds it pending until all its runs end, then counts it lost.
 */
function tallyCohort(
  chains: readonly (readonly CohortRun[])[]
): Map<string, TaskTally> {
  const tallies = new Map<string, TaskTally>();
  const tally = (task: string) => {
    const existing = tallies.get(task);
    if (existing) return existing;
    const created = emptyTally();
    tallies.set(task, created);
    return created;
  };
  const scored = new Set<string>();
  for (const chain of chains) {
    const trials = chain.flatMap((run) => run.trials);
    const measuredTasks = new Set<string>();
    for (const trial of trials) {
      if (isUnmeasuredEvalTrial(trial)) continue;
      measuredTasks.add(trial.taskName);
      const key = JSON.stringify([trial.runId, trial.trialName]);
      if (scored.has(key)) continue;
      scored.add(key);
      const taskTally = tally(trial.taskName);
      if (trial.taskDigest) taskTally.digests.add(trial.taskDigest);
      if (trial.reward === 1) taskTally.passes.push(trial);
      else taskTally.failed++;
    }
    const ended = chain.every(isTerminalEvalRun);
    const tasks = new Set([
      ...chain.flatMap((run) => run.selectedTasks ?? []),
      ...trials.map(({ taskName }) => taskName),
    ]);
    for (const task of tasks) {
      const taskTally = tally(task);
      if (measuredTasks.has(task)) continue;
      if (ended) taskTally.lost++;
      else taskTally.pending++;
    }
  }
  return tallies;
}

/** Mean of the values the trials reported; null when none did. */
function reportedMean(
  trials: readonly EvaluationCohortTrial[],
  key: 'factoryCredits' | 'agentDurationMs'
): number | null {
  const values = trials
    .map((trial) => trial[key])
    .filter((value) => value !== undefined);
  return values.length > 0 ? mean(values) : null;
}

function taskResult({
  passes,
  failed,
  lost,
  pending,
}: TaskTally): EvaluationCohortTaskResult {
  return {
    passed: passes.length,
    failed,
    lost,
    pending,
    passCreditsMean: reportedMean(passes, 'factoryCredits'),
    passAgentDurationMsMean: reportedMean(passes, 'agentDurationMs'),
  };
}

const MINSTD_MODULUS = 2147483647;

// Park-Miller MINSTD, a seeded PRNG, so equal input yields an equal interval.
// Every product stays below 2^53, so the arithmetic is exact.
function minstd(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % MINSTD_MODULUS;
    return state / MINSTD_MODULUS;
  };
}

/** Nearest-rank 2.5th and 97.5th percentiles of bootstrap means of `values`. */
function bootstrapMeanCi95(values: readonly number[]): {
  low: number;
  high: number;
} {
  const random = minstd(1);
  const means = Array.from({ length: BOOTSTRAP_RESAMPLES }, () => {
    let sum = 0;
    for (let draw = 0; draw < values.length; draw++) {
      sum += values[Math.floor(random() * values.length)]!;
    }
    return sum / values.length;
  }).sort((a, b) => a - b);
  return {
    low: means[BOOTSTRAP_TAIL - 1]!,
    high: means[BOOTSTRAP_RESAMPLES - BOOTSTRAP_TAIL - 1]!,
  };
}

type ComparedTask = EvaluationComparisonResponse['tasks'][number];

function passRate({ passed, failed }: EvaluationCohortTaskResult): number {
  return passed / (passed + failed);
}

/** Candidate over baseline sum of `key`, over the tasks both cohorts report. */
function passMeanRatio(
  tasks: readonly ComparedTask[],
  key: 'passCreditsMean' | 'passAgentDurationMsMean'
): number | null {
  let baseline = 0;
  let candidate = 0;
  for (const task of tasks) {
    const baselineMean = task.baseline[key];
    const candidateMean = task.candidate[key];
    if (baselineMean === null || candidateMean === null) continue;
    baseline += baselineMean;
    candidate += candidateMean;
  }
  return baseline === 0 ? null : candidate / baseline;
}

function summarize(
  tasks: readonly ComparedTask[]
): EvaluationComparisonResponse['summary'] {
  const paired = tasks.filter(
    ({ baseline, candidate, digestMismatch }) =>
      !digestMismatch &&
      baseline.passed + baseline.failed > 0 &&
      candidate.passed + candidate.failed > 0
  );
  if (paired.length === 0) return null;
  return {
    baselineAccuracy: mean(paired.map(({ baseline }) => passRate(baseline))),
    candidateAccuracy: mean(paired.map(({ candidate }) => passRate(candidate))),
    accuracyDeltaCi95: bootstrapMeanCi95(
      paired.map(
        ({ baseline, candidate }) => passRate(candidate) - passRate(baseline)
      )
    ),
    creditsRatio: passMeanRatio(paired, 'passCreditsMean'),
    agentDurationRatio: passMeanRatio(paired, 'passAgentDurationMsMean'),
  };
}

/**
 * Compares two cohorts of `runs`, named by run id, task by task under the
 * semantics `EvaluationComparisonResponseSchema` documents. Refuses a
 * requested run absent from `runs` (the first in baseline, then candidate
 * order), runs that do not share one dataset, and a rerun or GPU lane whose
 * chain leaves its own cohort. A task whose measured trials recorded more than
 * one task digest ran different content, so it is not paired; a trial that
 * recorded none matches any.
 */
export function compareEvaluationCohorts({
  baseline,
  candidate,
  runs,
}: {
  baseline: readonly string[];
  candidate: readonly string[];
  runs: readonly CohortRun[];
}): EvaluationComparisonOutcome {
  const byId = new Map(runs.map((run) => [run.evalRunId, run]));
  const missing = [...baseline, ...candidate].find((id) => !byId.has(id));
  if (missing !== undefined) {
    return { kind: 'runNotFound', evalRunId: missing };
  }
  const cohortRuns = (ids: readonly string[]) =>
    ids.flatMap((id) => byId.get(id) ?? []);
  const baselineRuns = cohortRuns(baseline);
  const candidateRuns = cohortRuns(candidate);
  const requested = [...baselineRuns, ...candidateRuns];
  const [first] = requested;
  if (
    first === undefined ||
    requested.some(({ dataset }) => dataset !== first.dataset)
  ) {
    return { kind: 'mixedDatasets' };
  }
  const baselineChains = groupChains(baselineRuns);
  if ('outsideCohort' in baselineChains) {
    return {
      kind: 'replacedRunOutsideCohort',
      evalRunId: baselineChains.outsideCohort,
    };
  }
  const candidateChains = groupChains(candidateRuns);
  if ('outsideCohort' in candidateChains) {
    return {
      kind: 'replacedRunOutsideCohort',
      evalRunId: candidateChains.outsideCohort,
    };
  }
  const baselineTallies = tallyCohort(baselineChains.chains);
  const candidateTallies = tallyCohort(candidateChains.chains);
  const tasks = [
    ...new Set([...baselineTallies.keys(), ...candidateTallies.keys()]),
  ]
    .sort()
    .map((taskName): ComparedTask => {
      const baselineTally = baselineTallies.get(taskName) ?? emptyTally();
      const candidateTally = candidateTallies.get(taskName) ?? emptyTally();
      const digests = new Set([
        ...baselineTally.digests,
        ...candidateTally.digests,
      ]);
      return {
        taskName,
        digestMismatch: digests.size > 1,
        baseline: taskResult(baselineTally),
        candidate: taskResult(candidateTally),
      };
    });
  return {
    kind: 'compared',
    comparison: {
      dataset: first.dataset,
      pendingEvalRunIds: requested
        .filter((run) => !isTerminalEvalRun(run))
        .map(({ evalRunId }) => evalRunId),
      summary: summarize(tasks),
      tasks,
    },
  };
}
