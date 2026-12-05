import z from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import {
  AnalyticsMetricsV2QuerySchema,
  CanonicalTokenMetricsSchema,
  CanonicalTokenMetricsWriteSchema,
} from '../analytics/schemas';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export const AgentEffectivenessIsoDateSchema = z
  .string()
  .regex(ISO_DATE_PATTERN)
  .refine(isValidIsoDate, { message: 'Invalid calendar date' });

export const AgentEffectivenessDateRangeSchema = z.enum([
  'custom',
  'lifetime',
  'last_30_days',
  'last_90_days',
]);

export const AgentEffectivenessUsageRequestSchema = z
  .object({
    dateRange: AgentEffectivenessDateRangeSchema.default('custom').describe(
      'The period to report: lifetime, last_30_days, last_90_days, or custom (the default), which takes startDate and endDate.'
    ),
    startDate: AgentEffectivenessIsoDateSchema.optional().describe(
      'First day of a custom dateRange, as YYYY-MM-DD.'
    ),
    endDate: AgentEffectivenessIsoDateSchema.optional().describe(
      'Last day of a custom dateRange, as YYYY-MM-DD, inclusive.'
    ),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (
      request.dateRange === 'custom' &&
      (!request.startDate || !request.endDate)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'startDate and endDate are required when dateRange is custom',
        path: ['startDate'],
      });
    }
  });

export const AgentEffectivenessCodingUsageRowSchema = z.object({
  organizationId: z.string(),
  userId: z.string(),
  userEmail: z.string().nullable(),
  sessions: z.number(),
  billingEvents: z.number(),
  billableTokens: z.number(),
  droidCommits: z.number(),
  droidPrsCreated: z.number(),
  toolCalls: z.number(),
  skillCalls: z.number(),
  fileOperations: z.number(),
});

export const AgentEffectivenessOrganizationTotalSchema = z.object({
  organizationId: z.string(),
  sessions: z.number(),
  billingEvents: z.number(),
  billableTokens: z.number(),
});

export const AgentEffectivenessReportEntitlementResponseSchema = z.object({
  enabled: z.boolean(),
  organizationId: z.string(),
  organizationName: z.string().optional(),
  supportedDateRanges: z.array(AgentEffectivenessDateRangeSchema).optional(),
  maxDateRangeDays: z.number().positive().optional(),
});

export const AgentEffectivenessUsageResponseSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string().optional(),
  startDate: z.string(),
  endDate: z.string(),
  generatedAt: z.string(),
  codingUsage: z.array(AgentEffectivenessCodingUsageRowSchema),
  totalUsage: AgentEffectivenessOrganizationTotalSchema.optional(),
});

export const AgentEffectivenessTokenUsageRequestSchema =
  AgentEffectivenessUsageRequestSchema.innerType()
    .extend({
      ...AnalyticsMetricsV2QuerySchema.shape,
      measure: z.literal('tokens'),
    })
    .strip()
    .superRefine((request, context) => {
      const legacyDateRequest = AgentEffectivenessUsageRequestSchema.safeParse({
        dateRange: request.dateRange,
        startDate: request.startDate,
        endDate: request.endDate,
      });
      if (!legacyDateRequest.success) {
        for (const issue of legacyDateRequest.error.issues)
          context.addIssue(issue);
      }
    });

const AgentEffectivenessTokenCodingRowBase =
  AgentEffectivenessCodingUsageRowSchema.omit({
    billableTokens: true,
  }).extend({
    billingEvents: z.number().nullable(),
  });
const AgentEffectivenessTokenOrganizationTotalBase =
  AgentEffectivenessOrganizationTotalSchema.omit({
    billableTokens: true,
  }).extend({
    billingEvents: z.number().nullable(),
  });

export const AgentEffectivenessTokenCodingUsageRowSchema =
  AgentEffectivenessTokenCodingRowBase.extend({
    usage_metrics: z.object({ tokens: CanonicalTokenMetricsSchema }),
  });
export const AgentEffectivenessTokenOrganizationTotalSchema =
  AgentEffectivenessTokenOrganizationTotalBase.extend({
    usage_metrics: z.object({ tokens: CanonicalTokenMetricsSchema }),
  });
const AgentEffectivenessTokenMetaSchema = z.object({
  metrics_version: z.string(),
  requested_measure: z.string(),
  clock: z.string(),
  population: z.string(),
  native_count_basis: z.string(),
});
export const AgentEffectivenessTokenUsageResponseSchema =
  AgentEffectivenessUsageResponseSchema.extend({
    codingUsage: z.array(AgentEffectivenessTokenCodingUsageRowSchema),
    totalUsage: AgentEffectivenessTokenOrganizationTotalSchema,
    meta: AgentEffectivenessTokenMetaSchema,
  });
export const AgentEffectivenessTokenUsageResponseWriteSchema = wireRole(
  AgentEffectivenessTokenUsageResponseSchema.extend({
    codingUsage: z.array(
      AgentEffectivenessTokenCodingRowBase.extend({
        usage_metrics: z.object({ tokens: CanonicalTokenMetricsWriteSchema }),
      })
    ),
    totalUsage: AgentEffectivenessTokenOrganizationTotalBase.extend({
      usage_metrics: z.object({ tokens: CanonicalTokenMetricsWriteSchema }),
    }),
    meta: AgentEffectivenessTokenMetaSchema.extend({
      metrics_version: z.literal('2'),
      requested_measure: z.literal('tokens'),
    }),
  }),
  'write'
);

export const AgentEffectivenessRecentRunResponseSchema = z.object({
  /** Whether the org had at least one qualifying agent-effectiveness run in the trailing window. */
  hadRunInLastWeek: z.boolean(),
});
