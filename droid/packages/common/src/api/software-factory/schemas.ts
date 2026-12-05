import { z } from 'zod';

import { SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS } from './constants';
import { SoftwareFactoryPullRequestState } from './enums';

export const SoftwareFactoryRangeSchema = z.enum(['7d', '30d', '90d']);
export const SoftwareFactoryMetricsQuerySchema = z
  .object({
    repoFullNames: z.array(z.string().trim().min(1).max(300)).optional(),
    range: SoftwareFactoryRangeSchema.optional().default('7d'),
  })
  .strict();
export const SoftwareFactoryRepoGroupSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(80),
    repoFullNames: z.array(z.string().trim().min(1).max(300)).min(1).max(500),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();

export const SoftwareFactoryRepoGroupsConfigSchema = z
  .object({
    groups: z.array(SoftwareFactoryRepoGroupSchema).max(50),
    defaultGroupId: z.string().trim().min(1).max(128).nullable(),
  })
  .strict();

export const SoftwareFactoryTriageInputReportSchema = z
  .object({
    automationId: z.string().min(1),
    runId: z.string().min(1),
    messagesConsumed: z.number().int().nonnegative(),
    occurredAt: z.number().int().positive(),
  })
  .strict();

export const SoftwareFactoryTriageInputReportResponseSchema = z.object({
  ok: z.literal(true),
});

/**
 * @deprecated Contract of the legacy pull-request-metadata compatibility
 * route, kept until the supported desktop minimum version calls
 * `POST /api/v1/pull-requests/metadata` instead.
 */
export const SoftwareFactoryPullRequestMetadataRequestSchema = z
  .object({
    urls: z
      .array(z.string().url())
      .max(SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS),
  })
  .strict();

/**
 * @deprecated See `SoftwareFactoryPullRequestMetadataRequestSchema`.
 */
export const SoftwareFactoryPullRequestMetadataResponseSchema = z
  .object({
    pullRequests: z
      .array(
        z
          .object({
            body: z.string().nullable(),
            state: z.string().min(1),
            title: z.string().min(1).max(500),
            url: z.string().url().max(2048),
          })
          .strict()
      )
      .max(SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS),
    unavailableUrls: z
      .array(z.string().url().max(2048))
      .max(SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS),
  })
  .strict();

/**
 * @deprecated Contract of the legacy pull-request-titles compatibility
 * route, kept until the supported desktop minimum version calls
 * `POST /api/v1/pull-requests/metadata` instead.
 */
export const SoftwareFactoryPullRequestTitlesRequestSchema = z
  .object({
    urls: z.array(z.string().url().max(2048)).max(100),
  })
  .strict();

/** @deprecated See `SoftwareFactoryPullRequestTitlesRequestSchema`. */
export const SoftwareFactoryPullRequestTitlesResponseSchema = z
  .object({
    pullRequests: z
      .array(
        z
          .object({
            openedAt: z.string().datetime(),
            state: z.nativeEnum(SoftwareFactoryPullRequestState),
            url: z.string().url().max(2048),
            title: z.string().min(1).max(500),
          })
          .strict()
      )
      .max(100),
  })
  .strict();

export const SoftwareFactoryMetricPointSchema = z.object({
  date: z.string(),
  label: z.string(),
  value: z.number(),
});

export const SoftwareFactoryMetricSchema = z.object({
  value: z.number(),
  previousValue: z.number(),
  changePercentage: z.number().nullable(),
  data: z.array(SoftwareFactoryMetricPointSchema),
});

/**
 * Exported so the wire-schema check keeps attributing its closed `kind` enum
 * to this schema rather than to the stage metric that embeds it.
 * @public
 */
export const SoftwareFactoryStageMetricStatusSchema = z.object({
  label: z.string(),
  kind: z.enum(['healthy', 'partial', 'unhealthy']),
  healthy: z.number(),
  total: z.number(),
});

export const SoftwareFactoryStageMetricSchema = z.object({
  key: z.string(),
  label: z.string(),
  valueLabel: z.string(),
  tooltip: z.string().optional(),
  tone: z.enum(['default', 'orange']).optional(),
  data: SoftwareFactoryMetricSchema,
  status: SoftwareFactoryStageMetricStatusSchema.optional(),
});

export const SoftwareFactoryStageMetricsDataSchema = z.object({
  stage: z.enum(['triage', 'codegen', 'validate', 'docs', 'monitor']),
  metrics: z.array(SoftwareFactoryStageMetricSchema),
});

export const SoftwareFactoryWorkflowRunsRepositorySchema = z.object({
  fullName: z.string(),
  configured: z.boolean(),
  value: z.number(),
  lastRunAt: z.string().nullable(),
});

export const SoftwareFactoryWorkflowRunsRepositorySeriesSchema = z.record(
  SoftwareFactoryMetricSchema
);

export const SoftwareFactoryPrsValidatedBreakdownSchema = z.object({
  qa: z.number(),
  codeReview: z.number(),
});

export const SoftwareFactoryPrsValidatedRepositorySchema = z.object({
  fullName: z.string(),
  qaConfigured: z.boolean(),
  codeReviewConfigured: z.boolean(),
  qa: z.number(),
  codeReview: z.number(),
  value: z.number(),
  qaLastRunAt: z.string().nullable(),
  codeReviewLastRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
});

export const SoftwareFactoryPrsValidatedSeriesSchema = z.object({
  qa: SoftwareFactoryMetricSchema,
  codeReview: SoftwareFactoryMetricSchema,
});

export const SoftwareFactoryPrsValidatedRepositorySeriesSchema = z.record(
  SoftwareFactoryPrsValidatedSeriesSchema
);

/**
 * Exported so the wire-schema check counts its closed `range` enum once
 * rather than once per response schema that embeds it.
 * @public
 */
export const SoftwareFactoryMetricMetaSchema = z.object({
  org_id: z.string(),
  range: SoftwareFactoryRangeSchema,
  start_date: z.string(),
  end_date: z.string(),
  previous_start_date: z.string(),
  previous_end_date: z.string(),
  refreshed_at: z.number(),
  cache_ttl_ms: z.number(),
});

export const SoftwareFactoryMetricResponseSchema = z.object({
  data: SoftwareFactoryMetricSchema,
  meta: SoftwareFactoryMetricMetaSchema,
});

export const SoftwareFactoryStageMetricsResponseSchema = z.object({
  data: SoftwareFactoryStageMetricsDataSchema,
  meta: SoftwareFactoryMetricMetaSchema,
});

export const SoftwareFactoryWorkflowRunsResponseSchema = z.object({
  data: SoftwareFactoryMetricSchema,
  repositories: z.array(SoftwareFactoryWorkflowRunsRepositorySchema).optional(),
  repositorySeries:
    SoftwareFactoryWorkflowRunsRepositorySeriesSchema.optional(),
  meta: SoftwareFactoryMetricMetaSchema,
});

export const SoftwareFactoryPrsValidatedResponseSchema = z.object({
  data: SoftwareFactoryMetricSchema,
  breakdown: SoftwareFactoryPrsValidatedBreakdownSchema,
  repositories: z.array(SoftwareFactoryPrsValidatedRepositorySchema).optional(),
  series: SoftwareFactoryPrsValidatedSeriesSchema.optional(),
  repositorySeries:
    SoftwareFactoryPrsValidatedRepositorySeriesSchema.optional(),
  meta: SoftwareFactoryMetricMetaSchema,
});
