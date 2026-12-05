import {
  EvaluationArtifactPreviewSchema,
  EvaluationArtifactsResponseSchema,
  EvaluationStatusResponseSchema,
  EvaluationTrialOutcome,
  EvaluationTrialsResponseSchema,
} from '@factory/common/api/v0/evaluations';
import { DROID_COMMAND_EVALS_RUNS_READ } from '@factory/droid-sdk-core/protocol/tools';
import {
  getEvaluationRunLevelArtifacts,
  getEvaluationTrialKey,
  getEvaluationTrialOutcome,
} from '@factory/utils/evaluations';

import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import {
  readEvalRunResultSchema,
  readEvalRunSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  evaluationCommand,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type { ReadEvalRunResult } from '@/tools/executors/client/evaluations/types';

import type {
  EvaluationArtifact,
  EvaluationTrial,
} from '@factory/common/api/v0/evaluations';

const TRIAL_LIST_LIMIT = 20;
const EXCEPTION_MESSAGE_MAX_CHARS = 500;
const ARTIFACT_EXCERPT_CHARS = 16_000;
/** Leaves room for each excerpt's ID and offsets inside the 64 KB tool output cap. */
const ARTIFACTS_OUTPUT_BUDGET_BYTES = 60_000;

/** JSON escaping can multiply a string's size, so budgets count its encoded form. */
function encodedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

/** The longest prefix of `text` whose encoded form fits in `budgetBytes`. */
function fitEncodedBytes(text: string, budgetBytes: number): string {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encodedBytes(text.slice(0, mid)) <= budgetBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function matchesTrial(trial: EvaluationTrial, selector: string): boolean {
  return (
    trial.taskName === selector ||
    trial.taskId === selector ||
    trial.trialName === selector ||
    // Dataset task names omit the namespace a run's task names carry, as in `terminal-bench/<task>`.
    trial.taskName?.split('/').at(-1) === selector
  );
}

const evaluationRunPath = (evalRunId: string) =>
  `/api/v0/evaluations/${encodeURIComponent(evalRunId)}`;

/**
 * A trial's files are listed under its row, so their trial directory prefix
 * is noise. `evalRunId` names the run that owns the file.
 */
function artifactRef(
  evalRunId: string,
  {
    artifactId,
    relativePath,
    contentType,
    sizeBytes,
    sessionId,
  }: EvaluationArtifact,
  prefix = ''
) {
  return {
    evalRunId,
    artifactId,
    relativePath: relativePath.startsWith(prefix)
      ? relativePath.slice(prefix.length)
      : relativePath,
    contentType,
    sizeBytes,
    sessionId,
  };
}

async function readRunArtifacts(
  evalRunId: string,
  signal: AbortSignal | undefined
): Promise<EvaluationArtifact[]> {
  const { artifacts } = await requestEvaluationsApi(
    `${evaluationRunPath(evalRunId)}/artifacts`,
    EvaluationArtifactsResponseSchema,
    signal
  );
  return artifacts;
}

/**
 * The run that owns each artifact. A run reports trials pooled from earlier
 * runs, and their files stay with the run that produced them.
 */
async function artifactOwners(
  evalRunId: string,
  artifactIds: string[],
  signal: AbortSignal | undefined
): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  const claim = (runId: string, artifacts: EvaluationArtifact[]) => {
    for (const { artifactId } of artifacts)
      if (artifactIds.includes(artifactId) && !owners.has(artifactId))
        owners.set(artifactId, runId);
  };
  claim(evalRunId, await readRunArtifacts(evalRunId, signal));
  if (artifactIds.every((artifactId) => owners.has(artifactId))) return owners;
  const { trials } = await requestEvaluationsApi(
    `${evaluationRunPath(evalRunId)}/trials`,
    EvaluationTrialsResponseSchema,
    signal
  );
  const sources = new Set(
    trials.flatMap((trial) =>
      trial.evalRunId !== evalRunId ? [trial.evalRunId] : []
    )
  );
  const sourceArtifacts = await Promise.all(
    [...sources].map(async (source) => ({
      source,
      artifacts: await readRunArtifacts(source, signal),
    }))
  );
  for (const { source, artifacts } of sourceArtifacts) claim(source, artifacts);
  return owners;
}

export const readEvalRunCommand = evaluationCommand({
  name: DROID_COMMAND_EVALS_RUNS_READ,
  replaces: ['read-eval-run-cli', 'ReadEvalRun'],
  description:
    "Read one evaluation run's latest reported status, score, outcome counts against the selected tasks, usage, up to 20 non-passing trials, and the names of up to 20 passing trials; pass taskOutcomes for every trial's outcome and reward instead. While the run is active, also lists the trials running with their elapsed time and the queued tasks; once it has ended, queuedTasks lists selected tasks that never reported. An errored run, or a call with trials, also lists runArtifacts, such as the runner log. Pass trials, named from those lists, for full trial rows with their artifact lists, then artifactIds to read those artifacts, such as transcripts and verifier output; read the same file across trials in one call. A trial an earlier run produced carries that run's evalRunId, and its artifacts are read through the run that reports it.",
  input: readEvalRunSchema,
  result: readEvalRunResultSchema,
  readOnly: true,
  request: {
    action: 'read the evaluation run',
    statusMessages: {
      404: 'Evaluation run or artifact not found.',
      422: 'This artifact cannot be previewed. Non-UTF-8 files have no preview.',
    },
  },
  oversizeMessage:
    'Evaluation run output exceeds the 64 KB limit. Retry with fewer trials.',
  async run(
    { evalRunId, trials: selectors, artifactIds, offset, taskOutcomes },
    signal
  ): Promise<ReadEvalRunResult> {
    const runPath = evaluationRunPath(evalRunId);

    if (offset !== undefined && artifactIds?.length !== 1)
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        'offset applies only with exactly one artifact in artifactIds.'
      );
    if (taskOutcomes && (selectors || artifactIds))
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        'Pass taskOutcomes without trials or artifactIds.'
      );
    if (artifactIds !== undefined) {
      if (selectors)
        throw new DroidCommandError(
          DroidCommandFailureCode.InvalidInput,
          'Pass either trials or artifactIds, not both.'
        );
      const owners = await artifactOwners(evalRunId, artifactIds, signal);
      const previews = await Promise.all(
        artifactIds.map(async (artifactId) => ({
          artifactId,
          preview: await requestEvaluationsApi(
            `${evaluationRunPath(owners.get(artifactId) ?? evalRunId)}/artifacts/${artifactId}/preview`,
            EvaluationArtifactPreviewSchema,
            signal
          ),
        }))
      );
      const start = offset ?? 0;
      let remainingBytes = ARTIFACTS_OUTPUT_BUDGET_BYTES;
      return {
        artifacts: previews.map(({ artifactId, preview }) => {
          if (start > 0 && start >= preview.text.length)
            throw new DroidCommandError(
              DroidCommandFailureCode.InvalidInput,
              `offset ${start} is past the end of the readable preview (${preview.text.length} characters).${preview.truncated ? ' The rest of the file cannot be previewed.' : ''}`
            );
          const text = fitEncodedBytes(
            preview.text.slice(start, start + ARTIFACT_EXCERPT_CHARS),
            remainingBytes
          );
          remainingBytes -= encodedBytes(text);
          const end = start + text.length;
          return {
            artifactId,
            text,
            nextOffset: end < preview.text.length ? end : null,
            previewLength: preview.text.length,
            previewTruncated: preview.truncated,
          };
        }),
      };
    }

    const [run, { trials, summary: progress }] = await Promise.all([
      requestEvaluationsApi(runPath, EvaluationStatusResponseSchema, signal),
      requestEvaluationsApi(
        `${runPath}/trials`,
        EvaluationTrialsResponseSchema,
        signal
      ),
    ]);
    const classified = trials.map((trial) => ({
      trial,
      outcome: getEvaluationTrialOutcome(trial),
    }));
    if (taskOutcomes)
      return {
        run,
        ...(progress && { outcomes: progress.outcomes }),
        taskOutcomes: classified.map(({ trial, outcome }) => ({
          taskName: trial.taskName,
          outcome,
          reward: trial.reward,
        })),
      };

    // An errored run's cause is usually only in run-level files such as the runner log.
    const artifacts =
      selectors || run.status === 'error'
        ? await readRunArtifacts(evalRunId, signal)
        : undefined;
    const now = Date.now();

    const summary = {
      run,
      ...(progress && {
        ...progress,
        runningTrials:
          progress.runningTrials
            ?.slice(0, TRIAL_LIST_LIMIT)
            .map(({ taskName, startedAt }) => ({
              taskName,
              startedAt,
              elapsedSeconds: Math.max(
                0,
                Math.floor((now - Date.parse(startedAt)) / 1000)
              ),
            })) ?? null,
      }),
      ...(artifacts && {
        runArtifacts: getEvaluationRunLevelArtifacts(artifacts, trials).map(
          (artifact) => artifactRef(evalRunId, artifact)
        ),
      }),
    };

    if (selectors && artifacts) {
      // One read per source run, shared by the trials it produced.
      const artifactsByRun = new Map([[evalRunId, Promise.resolve(artifacts)]]);
      const sourceArtifacts = (source: string) => {
        let read = artifactsByRun.get(source);
        if (!read) {
          read = readRunArtifacts(source, signal);
          artifactsByRun.set(source, read);
        }
        return read;
      };
      const selected = await Promise.all(
        classified
          .filter(({ trial }) =>
            selectors.some((selector) => matchesTrial(trial, selector))
          )
          .map(async ({ trial, outcome }) => {
            const source = trial.evalRunId;
            return {
              ...trial,
              outcome,
              artifacts: (await sourceArtifacts(source))
                .filter(
                  (artifact) =>
                    getEvaluationTrialKey(artifact) ===
                    getEvaluationTrialKey(trial)
                )
                .map((artifact) =>
                  artifactRef(source, artifact, `${trial.trialName}/`)
                ),
            };
          })
      );
      return {
        ...summary,
        trials: selected,
        unmatchedTrials: selectors.filter(
          (selector) => !trials.some((trial) => matchesTrial(trial, selector))
        ),
      };
    }

    return {
      ...summary,
      passingTrials: classified
        .filter(({ outcome }) => outcome === EvaluationTrialOutcome.Passed)
        .slice(0, TRIAL_LIST_LIMIT)
        .map(({ trial: { taskName, trialName } }) => ({ taskName, trialName })),
      nonPassingTrials: classified
        .filter(({ outcome }) => outcome !== EvaluationTrialOutcome.Passed)
        .slice(0, TRIAL_LIST_LIMIT)
        .map(({ trial, outcome }) => ({
          taskId: trial.taskId,
          taskName: trial.taskName,
          trialName: trial.trialName,
          outcome,
          reward: trial.reward,
          failureMode: trial.failureMode,
          exceptionType: trial.exceptionType,
          exceptionMessage:
            trial.exceptionMessage?.slice(0, EXCEPTION_MESSAGE_MAX_CHARS) ??
            null,
          testsPassed: trial.testsPassed,
          testsTotal: trial.testsTotal,
        })),
    };
  },
});
