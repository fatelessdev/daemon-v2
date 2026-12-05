import { z } from 'zod';

import { READINESS_CRITERIA } from '@factory/common/agentReadiness';

// Agent Readiness report criteria, shared by the readiness prompt and store
const signalEvaluationSchema = z.object({
  numerator: z
    .number()
    .min(0)
    .nullable()
    .describe('Number of items that passed the criterion, or null if skipped'),
  denominator: z.number().min(1).describe('Total number of items evaluated'),
  rationale: z.string().min(1).describe('Explanation of the evaluation result'),
});

// Schema that enforces required criterion keys from READINESS_CRITERIA
export const readinessReportSchemaShape = READINESS_CRITERIA.reduce(
  (acc, criterion) => {
    acc[criterion.id] = signalEvaluationSchema;
    return acc;
  },
  {} as Record<string, typeof signalEvaluationSchema>
);

// Built-in criteria are required; organizations define additional criteria
// at runtime, each with the same evaluation shape.
export const readinessReportSchema = z
  .object(readinessReportSchemaShape)
  .catchall(signalEvaluationSchema);
