import {
  CreateEvaluationRequestSchema,
  EvaluationSchema,
} from '@factory/common/api/v0/evaluations';
import { ToolExecutionErrorType } from '@factory/common/session';
import { createEvalRunSchema } from '@factory/droid-core/tools/definitions/cli';
import { buildEvaluationDroidCliFlags } from '@factory/utils/evaluations';
import { getModelConfig, isAvailableInCLI } from '@factory/utils/llm';

import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import {
  EvaluationToolExecutor,
  getHttpStatus,
  getRejectionReason,
  requestEvaluationsApi,
  requireDatasetRef,
  resolveEvaluationSkills,
} from '@/tools/executors/client/evaluations/shared';

import type { CreateEvalRunResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

export class CreateEvalRunCliExecutor extends EvaluationToolExecutor<
  typeof createEvalRunSchema,
  CreateEvalRunResult
> {
  protected readonly inputSchema = createEvalRunSchema;

  protected readonly action = 'submit the evaluation run';

  protected readonly oversizeMessage =
    'The submitted run configuration exceeds the 64 KB output limit. The run was submitted; find it with ListEvalRuns instead of resubmitting.';

  protected async run(
    {
      dataset,
      model,
      reasoningEffort,
      agent,
      tasks,
      taskConcurrency,
      env,
      droidCliFlags,
      recordRequests,
      skills,
    }: z.output<typeof createEvalRunSchema>,
    signal: AbortSignal | undefined
  ): Promise<CreateEvalRunResult> {
    requireDatasetRef(dataset);
    if (!isAvailableInCLI(model))
      throw new EvaluationToolError({
        llmError: `"${model}" is not a Factory model the evaluation agent can run. Custom (BYOK) models are not supported.`,
      });
    const { supportedReasoningEfforts, defaultReasoningEffort } =
      getModelConfig(model);
    const effort = reasoningEffort ?? defaultReasoningEffort;
    if (!supportedReasoningEfforts.includes(effort))
      throw new EvaluationToolError({
        llmError: `${model} does not support reasoning effort "${effort}". Supported: ${supportedReasoningEfforts.join(', ')}.`,
      });

    const request = CreateEvaluationRequestSchema.parse({
      dataset,
      agent,
      droidCliFlags: [
        ...buildEvaluationDroidCliFlags(model, effort),
        ...droidCliFlags,
      ],
      tasks,
      taskConcurrency,
      env,
      recordRequests,
      skills: skills && (await resolveEvaluationSkills(skills, signal)),
    });

    let evaluation: z.output<typeof EvaluationSchema>;
    try {
      evaluation = await requestEvaluationsApi(
        '/api/v0/evaluations',
        EvaluationSchema,
        signal,
        request
      );
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 400 || status === 404)
        throw new EvaluationToolError({
          llmError: `The API rejected the submission and no run was created: ${getRejectionReason(error) ?? `HTTP ${status}`}`,
          errorType: ToolExecutionErrorType.ExternalAPIError,
        });
      if (status === undefined || status >= 500)
        throw new EvaluationToolError({
          llmError:
            'The submission outcome is unknown: the request failed or returned an invalid response after it may have been accepted. Check ListEvalRuns for a new run before resubmitting; every submission starts a new paid run.',
          errorType: ToolExecutionErrorType.ExternalAPIError,
        });
      throw error;
    }

    return { ...evaluation, request };
  }
}
