import { z } from 'zod';

import {
  DROID_COMMAND_NAMES,
  RiskLevel,
} from '@factory/droid-sdk-core/protocol/tools';

import { readEvalRunSchema } from '@/tools/executors/client/evaluations/schemas';
import {
  evaluationCommand,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';

export const cancelEvalRunCommand = evaluationCommand({
  name: DROID_COMMAND_NAMES.EvalsRunsCancel,
  description:
    'Cancel an evaluation run the user asked to stop: stop its runner and task sandboxes and mark it cancelled. Trials already reported keep their results; a run that already ended is unchanged. Check the result with evals runs read.',
  input: readEvalRunSchema.pick({ evalRunId: true }),
  result: z.object({}),
  request: {
    action: 'cancel the evaluation run',
    statusMessages: {
      403: 'Only the user or service account that submitted this run can cancel it.',
      404: 'Evaluation run not found.',
    },
  },
  oversizeMessage: 'The cancellation response exceeds the 64 KB output limit.',
  confirmation({ evalRunId }) {
    return {
      impactLevel: RiskLevel.HIGH,
      describe: async () => ({
        summary: `Cancel evaluation run ${evalRunId}`,
        riskLevelReason:
          'Stops a paid evaluation run; its unfinished trials cannot be resumed.',
      }),
    };
  },
  run: ({ evalRunId }, signal) =>
    requestEvaluationsApi(
      `/api/v0/evaluations/${encodeURIComponent(evalRunId)}`,
      z.object({}),
      signal,
      { method: 'DELETE' }
    ),
});
