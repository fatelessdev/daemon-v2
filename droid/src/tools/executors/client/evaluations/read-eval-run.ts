import {
  EvaluationArtifactPreviewSchema,
  EvaluationArtifactsResponseSchema,
  EvaluationStatusResponseSchema,
  EvaluationTrialsResponseSchema,
} from '@factory/common/api/v0/evaluations';
import { readEvalRunSchema } from '@factory/droid-core/tools/definitions/cli';
import {
  getEvaluationRunLevelArtifacts,
  getEvaluationTrialKey,
  isEvaluationTrialFinished,
} from '@factory/utils/evaluations';

import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import {
  EvaluationToolExecutor,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';

import type {
  EvaluationArtifact,
  EvaluationTrial,
} from '@factory/common/api/v0/evaluations';
import type { ReadEvalRunResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

const TRIAL_LIST_LIMIT = 20;
const EXCEPTION_MESSAGE_MAX_CHARS = 500;
const ARTIFACT_EXCERPT_CHARS = 16_000;
/** Leaves room for each excerpt's ID and offsets inside the 64 KB tool output cap. */
const ARTIFACTS_OUTPUT_BUDGET_BYTES = 60_000;

type TrialOutcome = NonNullable<ReadEvalRunResult['trials']>[number]['outcome'];
type UsageKey = keyof NonNullable<ReadEvalRunResult['usage']>;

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

/** An exception outranks any reward it produced. */
function classifyTrial(trial: EvaluationTrial): TrialOutcome {
  if (trial.exceptionType !== null) return 'errored';
  if (!isEvaluationTrialFinished(trial)) return 'pending';
  if (trial.passed === null) return 'unscored';
  return trial.passed ? 'passed' : 'failed';
}

function sumUsage(trials: readonly EvaluationTrial[], key: UsageKey) {
  const values = trials
    .map((trial) => trial[key])
    .filter((value) => value !== null);
  return {
    total: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
    reportingTrials: values.length,
  };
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

/** A trial's files are listed under its row, so their trial directory prefix is noise. */
function artifactRef(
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
    artifactId,
    relativePath: relativePath.startsWith(prefix)
      ? relativePath.slice(prefix.length)
      : relativePath,
    contentType,
    sizeBytes,
    sessionId,
  };
}

export class ReadEvalRunCliExecutor extends EvaluationToolExecutor<
  typeof readEvalRunSchema,
  ReadEvalRunResult
> {
  protected readonly inputSchema = readEvalRunSchema;

  protected readonly action = 'read the evaluation run';

  protected readonly oversizeMessage =
    'Evaluation run output exceeds the 64 KB limit. Retry with fewer trials.';

  protected readonly statusMessages = {
    404: 'Evaluation run or artifact not found.',
    422: 'This artifact cannot be previewed. Non-UTF-8 files have no preview.',
  };

  protected async run(
    {
      evalRunId,
      trials: selectors,
      artifactIds,
      offset,
    }: z.output<typeof readEvalRunSchema>,
    signal: AbortSignal | undefined
  ): Promise<ReadEvalRunResult> {
    const runPath = `/api/v0/evaluations/${encodeURIComponent(evalRunId)}`;

    if (offset !== undefined && artifactIds?.length !== 1)
      throw new EvaluationToolError({
        llmError:
          'offset applies only with exactly one artifact in artifactIds.',
      });
    if (artifactIds !== undefined) {
      if (selectors)
        throw new EvaluationToolError({
          llmError: 'Pass either trials or artifactIds, not both.',
        });
      const previews = await Promise.all(
        artifactIds.map(async (artifactId) => ({
          artifactId,
          preview: await requestEvaluationsApi(
            `${runPath}/artifacts/${artifactId}/preview`,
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
            throw new EvaluationToolError({
              llmError: `offset ${start} is past the end of the readable preview (${preview.text.length} characters).${preview.truncated ? ' The rest of the file cannot be previewed.' : ''}`,
            });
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

    const [run, { trials }] = await Promise.all([
      requestEvaluationsApi(runPath, EvaluationStatusResponseSchema, signal),
      requestEvaluationsApi(
        `${runPath}/trials`,
        EvaluationTrialsResponseSchema,
        signal
      ),
    ]);
    // An errored run's cause is usually only in run-level files such as the runner log.
    const artifacts =
      selectors || run.status === 'error'
        ? await requestEvaluationsApi(
            `${runPath}/artifacts`,
            EvaluationArtifactsResponseSchema,
            signal
          )
        : undefined;

    const classified = trials.map((trial) => ({
      trial,
      outcome: classifyTrial(trial),
    }));
    const counts = {
      passed: 0,
      failed: 0,
      errored: 0,
      unscored: 0,
      pending: 0,
    };
    for (const { outcome } of classified) counts[outcome] += 1;

    const summary = {
      run,
      outcomes: {
        selectedTasks: run.taskCount ?? null,
        reportedTrials: trials.length,
        ...counts,
      },
      usage: {
        inputTokens: sumUsage(trials, 'inputTokens'),
        cacheReadTokens: sumUsage(trials, 'cacheReadTokens'),
        cacheWriteTokens: sumUsage(trials, 'cacheWriteTokens'),
        outputTokens: sumUsage(trials, 'outputTokens'),
        thinkingTokens: sumUsage(trials, 'thinkingTokens'),
        factoryCredits: sumUsage(trials, 'factoryCredits'),
        agentDurationMs: sumUsage(trials, 'agentDurationMs'),
      },
      ...(artifacts && {
        runArtifacts: getEvaluationRunLevelArtifacts(
          artifacts.artifacts,
          trials
        ).map((artifact) => artifactRef(artifact)),
      }),
    };

    if (selectors && artifacts)
      return {
        ...summary,
        trials: classified
          .filter(({ trial }) =>
            selectors.some((selector) => matchesTrial(trial, selector))
          )
          .map(({ trial, outcome }) => ({
            ...trial,
            outcome,
            artifacts: artifacts.artifacts
              .filter(
                (artifact) =>
                  getEvaluationTrialKey(artifact) ===
                  getEvaluationTrialKey(trial)
              )
              .map((artifact) => artifactRef(artifact, `${trial.trialName}/`)),
          })),
        unmatchedTrials: selectors.filter(
          (selector) => !trials.some((trial) => matchesTrial(trial, selector))
        ),
      };

    return {
      ...summary,
      passingTrials: classified
        .filter(({ outcome }) => outcome === 'passed')
        .slice(0, TRIAL_LIST_LIMIT)
        .map(({ trial: { taskName, trialName } }) => ({ taskName, trialName })),
      nonPassingTrials: classified
        .filter(({ outcome }) => outcome !== 'passed' && outcome !== 'pending')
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
  }
}
