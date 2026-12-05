import {
  CreateEvaluationRequestSchema,
  EvaluationSchema,
} from '@factory/common/api/v0/evaluations';
import {
  DROID_COMMAND_NAMES,
  RiskLevel,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  buildEvaluationDroidCliFlags,
  formatFactoryDatasetRef,
  splitEvaluationTaskConcurrency,
} from '@factory/utils/evaluations';
import { getModelConfig, isAvailableInCLI } from '@factory/utils/llm';

import { getHttpStatus, getRejectionReason } from '@/api/schemas';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import {
  createEvalRunResultSchema,
  createEvalRunSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  describeEvaluationDatasets,
  evaluationCommand,
  isTransient,
  requestEvaluationsApi,
  requireDatasetRef,
  resolveEvaluationSkills,
} from '@/tools/executors/client/evaluations/shared';

/** Undefined for failures the executor already explains, such as 401 and 429. */
function describeSubmissionFailure(error: unknown): string | undefined {
  const status = getHttpStatus(error);
  if (status === 400 || status === 404)
    return `The API rejected the submission and no run was created: ${getRejectionReason(error) ?? `HTTP ${status}`}`;
  if (isTransient(status))
    return 'The submission outcome is unknown: the request failed or returned an invalid response after it may have been accepted. Check evals runs list for a new run before resubmitting; every submission starts a new paid run.';
  return undefined;
}

export const createEvalRunCommand = evaluationCommand({
  name: DROID_COMMAND_NAMES.EvalsRunsCreate,
  replaces: ['create-eval-run-cli', 'CreateEvalRun'],
  description:
    "Submit paid evaluation runs of Factory Droid, one per dataset in datasets, each over the tasks its reference selects (a bare name runs the dataset's latest tasks when the run starts). Submit only runs the user asked for, with their configuration. Several datasets share one runLabel and split taskConcurrency, and some can be submitted while others fail: runs lists the submitted runs and failures the datasets that were not confirmed. With nTrials, each task reports that many trials; trials an earlier run with the same configuration produced on the same task content count toward it, so only the missing trials run and are paid for. Every call starts new runs, so after an ambiguous failure check evals runs list (by runLabelPrefix when a label was returned) before retrying. A new run reads as dispatched until its runner starts.",
  input: createEvalRunSchema,
  result: createEvalRunResultSchema,
  request: {
    action: 'submit the evaluation run',
  },
  oversizeMessage:
    'The submitted run configuration exceeds the 64 KB output limit. The run was submitted; find it with evals runs list instead of resubmitting.',
  confirmation({ datasets, model, reasoningEffort, nTrials, droidCliFlags }) {
    const flags = droidCliFlags.length
      ? ` · flags: ${droidCliFlags.join(' ')}`
      : '';
    const trials = nTrials ? ` · ${nTrials} trials per task` : '';
    return {
      impactLevel: RiskLevel.HIGH,
      describe: async () => ({
        summary: `Submit one paid evaluation run per dataset: ${describeEvaluationDatasets(datasets)} · ${model}${reasoningEffort ? ` (${reasoningEffort})` : ''}${trials}${flags}`,
        riskLevelReason:
          'Starts paid evaluation runs that execute the agent on every selected task.',
      }),
    };
  },
  async run(
    {
      datasets,
      runLabel,
      presetId,
      nTrials,
      model,
      reasoningEffort,
      agent,
      taskConcurrency,
      env,
      droidCliFlags,
      skills,
    },
    signal
  ) {
    const refs = datasets.map(({ dataset }) =>
      formatFactoryDatasetRef(requireDatasetRef(dataset))
    );
    if (!isAvailableInCLI(model))
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        `"${model}" is not a Factory model the evaluation agent can run. Custom (BYOK) models are not supported.`
      );
    const { supportedReasoningEfforts, defaultReasoningEffort } =
      getModelConfig(model);
    const effort = reasoningEffort ?? defaultReasoningEffort;
    if (!supportedReasoningEfforts.includes(effort))
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        `${model} does not support reasoning effort "${effort}". Supported: ${supportedReasoningEfforts.join(', ')}.`
      );

    // The label groups the runs of one launch in evals runs list.
    const label =
      runLabel ??
      (datasets.length > 1 || presetId
        ? `preset-${crypto.randomUUID()}`
        : undefined);
    const concurrency =
      taskConcurrency === undefined
        ? undefined
        : splitEvaluationTaskConcurrency(taskConcurrency, datasets.length);
    const resolvedSkills =
      skills && (await resolveEvaluationSkills(skills, signal));
    const requests = datasets.map(({ taskNames }, index) =>
      CreateEvaluationRequestSchema.parse({
        dataset: refs[index],
        agent,
        droidCliFlags: [
          ...buildEvaluationDroidCliFlags(model, effort),
          ...droidCliFlags,
        ],
        tasks: taskNames,
        taskConcurrency: concurrency?.[index],
        env,
        skills: resolvedSkills,
        runLabel: label,
        presetId,
        nTrials,
      })
    );

    const submit = async (request: (typeof requests)[number]) => ({
      ...(await requestEvaluationsApi(
        '/api/v0/evaluations',
        EvaluationSchema,
        signal,
        { body: request }
      )),
      request,
    });
    // Admission counts the slots of runners already started without
    // reserving them, so concurrent creates could together exceed the
    // per-user limit. Each create returns once its runner exists.
    const outcomes: PromiseSettledResult<Awaited<ReturnType<typeof submit>>>[] =
      [];
    for (const request of requests) {
      try {
        outcomes.push({ status: 'fulfilled', value: await submit(request) });
      } catch (reason) {
        outcomes.push({ status: 'rejected', reason });
      }
    }
    const runs = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : []
    );
    const rejections = outcomes.flatMap((outcome, index) =>
      outcome.status === 'rejected'
        ? [{ dataset: requests[index].dataset, reason: outcome.reason }]
        : []
    );
    if (!runs.length) {
      const messages = rejections.map(({ reason }) =>
        describeSubmissionFailure(reason)
      );
      const unexplained = rejections.find((_, index) => !messages[index]);
      if (unexplained) throw unexplained.reason;
      throw new DroidCommandError(
        DroidCommandFailureCode.RequestFailed,
        [...new Set(messages)].join('\n')
      );
    }
    return {
      ...(label === undefined ? {} : { runLabel: label }),
      runs,
      failures: rejections.map(({ dataset, reason }) => {
        const detail = getRejectionReason(reason)?.replace(/\.$/, '');
        return {
          dataset,
          error:
            describeSubmissionFailure(reason) ??
            `The submission failed (HTTP ${getHttpStatus(reason)}${detail ? `: ${detail}` : ''}) and no run was created.`,
        };
      }),
    };
  },
});
