import { EvaluationListResponseSchema } from '@factory/common/api/v0/evaluations';
import { DROID_COMMAND_EVALS_RUNS_LIST } from '@factory/droid-sdk-core/protocol/tools';

import { listEvalRunsSchema } from '@/tools/executors/client/evaluations/schemas';
import {
  evaluationCommand,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';

export const listEvalRunsCommand = evaluationCommand({
  name: DROID_COMMAND_EVALS_RUNS_LIST,
  replaces: ['list-eval-runs-cli', 'ListEvalRuns'],
  description:
    'List evaluation runs in the organization, newest first, each with its reported factoryCredits. Use runLabelPrefix to view a labelled batch. Narrow with dataset, model, status or search, and keep the same filters and sort when passing pagination.nextCursor. Pass an evalRunId to evals runs read for details.',
  input: listEvalRunsSchema,
  result: EvaluationListResponseSchema,
  readOnly: true,
  request: {
    action: 'list evaluation runs',
    failureNote: 'This is not an empty run history.',
    statusMessages: {
      400: 'The API rejected the list parameters. A cursor only works with the sort order it came from; for an invalid cursor, restart without a cursor.',
    },
  },
  oversizeMessage:
    'Evaluation run page exceeds the 64 KB output limit. Retry with a smaller limit and the same cursor. No rows or pagination tokens have been truncated.',
  async run(params, signal) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      // The API takes list filters as comma-separated values.
      query.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    return await requestEvaluationsApi(
      `/api/v0/evaluations?${query}`,
      EvaluationListResponseSchema.extend({
        evaluations: EvaluationListResponseSchema.shape.evaluations.max(
          params.limit
        ),
      }),
      signal
    );
  },
});
