import { z } from 'zod';

import {
  AgentReadinessReportUploadSchema,
  READINESS_CRITERIA,
  ReadinessApplicationTimeSchema,
} from '@factory/common/agentReadiness';
import { AgentReadinessReportResponseSchema } from '@factory/common/api/agent-readiness';

import type { FactoryAgentReadinessReport } from '@factory/common/agentReadiness';

const localAgentReadinessReportFields = AgentReadinessReportUploadSchema.omit({
  sessionId: true,
}).extend({
  reportId: z.string().min(1),
  createdAt: z.number().nonnegative(),
});

function requireLocalReadinessCriteria(
  report: Pick<FactoryAgentReadinessReport, 'report'>,
  ctx: z.RefinementCtx
): void {
  const missingCriteria = READINESS_CRITERIA.filter(
    (criterion) => !Object.hasOwn(report.report, criterion.id)
  );
  if (missingCriteria.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['report'],
      message: `Missing required readiness criteria: ${missingCriteria
        .map((criterion) => criterion.id)
        .join(', ')}`,
    });
  }
}

export const LocalAgentReadinessReportSchema = localAgentReadinessReportFields
  .extend({
    createdAt: ReadinessApplicationTimeSchema,
    report: AgentReadinessReportResponseSchema.shape.report,
    apps: AgentReadinessReportResponseSchema.shape.apps,
    sourceSessionId: AgentReadinessReportResponseSchema.shape.sourceSessionId,
    modelUsed: AgentReadinessReportResponseSchema.shape.modelUsed,
  })
  .superRefine(requireLocalReadinessCriteria);

export const LocalAgentReadinessReportWriteSchema =
  localAgentReadinessReportFields
    .extend({
      sourceSessionId: AgentReadinessReportUploadSchema.shape.sessionId,
    })
    .superRefine(requireLocalReadinessCriteria);
