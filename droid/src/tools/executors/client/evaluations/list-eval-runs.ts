import { EvaluationListResponseSchema } from '@factory/common/api/v0/evaluations';
import { listEvalRunsSchema } from '@factory/droid-core/tools/definitions/cli';

import {
  EvaluationToolExecutor,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';

import type { ListEvalRunsResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

export class ListEvalRunsCliExecutor extends EvaluationToolExecutor<
  typeof listEvalRunsSchema,
  ListEvalRunsResult
> {
  protected readonly inputSchema = listEvalRunsSchema;

  protected readonly action = 'list evaluation runs';

  protected readonly oversizeMessage =
    'Evaluation run page exceeds the 64 KB output limit. Retry with a smaller limit and the same cursor. No rows or pagination tokens have been truncated.';

  protected readonly failureNote = 'This is not an empty run history.';

  protected readonly statusMessages = {
    400: 'The API rejected the list parameters. A cursor only works with the sort order it came from; for an invalid cursor, restart without a cursor.',
  };

  protected async run(
    params: z.output<typeof listEvalRunsSchema>,
    signal: AbortSignal | undefined
  ): Promise<ListEvalRunsResult> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      // The API takes list filters as comma-separated values.
      query.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    return requestEvaluationsApi(
      `/api/v0/evaluations?${query}`,
      EvaluationListResponseSchema.extend({
        evaluations: EvaluationListResponseSchema.shape.evaluations.max(
          params.limit
        ),
      }),
      signal
    );
  }
}
