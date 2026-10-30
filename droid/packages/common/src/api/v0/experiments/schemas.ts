import { z } from 'zod';

import { ClientType } from '@factory/droid-sdk-core/protocol/shared';

import {
  EXPERIMENT_BUILDS_ON_MAX,
  EXPERIMENT_CLIENT_VERSION_MAX_LENGTH,
  EXPERIMENT_LINKS_MAX,
  EXPERIMENT_METRICS_MAX,
  EXPERIMENT_SEARCH_CREATORS_MAX,
  EXPERIMENT_SESSION_ID_MAX_LENGTH,
  EXPERIMENT_TEXT_MAX_LENGTH,
  RECENT_EXPERIMENT_LIMIT,
} from './constants';
import { PlatformEvalRunIdSchema } from '../../evaluations/schemas';
import {
  CreateEvaluationRequestSchema,
  EvaluationPresetIdSchema,
  EvaluationPresetInputSchema,
} from '../evaluations/schemas';

export const ExperimentIdSchema = z.string().uuid();

const ExperimentBuildsOnSchema = z
  .array(ExperimentIdSchema)
  .min(1)
  .max(EXPERIMENT_BUILDS_ON_MAX)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'Experiment IDs must be unique',
  });

// Platform run UUIDs only. Legacy named runs stay in BigQuery and will never
// have the Prem eval_runs row these links are meant to reference.
const ExperimentEvalRunIdsSchema = z
  .array(PlatformEvalRunIdSchema)
  .min(1)
  .max(EXPERIMENT_LINKS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'Eval run IDs must be unique',
  });

const ExperimentTargetDatasetsSchema = z
  .array(CreateEvaluationRequestSchema.shape.dataset)
  .min(1)
  .max(EXPERIMENT_LINKS_MAX)
  .refine((datasets) => new Set(datasets).size === datasets.length, {
    message: 'Target datasets must be unique',
  });

// The name is stored with the ID so the target still reads after the preset
// is renamed or deleted.
const ExperimentTargetPresetSchema = z.object({
  id: EvaluationPresetIdSchema,
  name: EvaluationPresetInputSchema.shape.name,
});

const MetricNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((name) => !name.includes('\0'));

const ExperimentMetricsSchema = z
  .record(MetricNameSchema, z.number().finite())
  .refine(
    (metrics) => {
      const count = Object.keys(metrics).length;
      return count > 0 && count <= EXPERIMENT_METRICS_MAX;
    },
    { message: `Between 1 and ${EXPERIMENT_METRICS_MAX} metrics are required` }
  );

const ExperimentBaselineSchema = z
  .object({
    experimentId: ExperimentIdSchema.optional().describe(
      'Earlier experiment whose result is the reference'
    ),
    metrics: ExperimentMetricsSchema.describe(
      'Reference metric values, keyed by metric name'
    ),
    lowerIsBetter: z
      .array(MetricNameSchema)
      .min(1)
      .max(EXPERIMENT_METRICS_MAX)
      .refine((names) => new Set(names).size === names.length, {
        message: 'Metric names must be unique',
      })
      .optional()
      .describe('Metric names where a lower value is better'),
    primaryMetric: MetricNameSchema.optional().describe(
      'Baseline metric that ranks experiments that beat the baseline. Required when there is more than one metric.'
    ),
  })
  .strict();

// Checked on create only, so baselines stored before the own-key check (which
// can name inherited properties such as `toString`) stay readable. jsonb
// reorders object keys, so a baseline with several metrics must name the one
// that ranks.
const CreateExperimentBaselineSchema = ExperimentBaselineSchema.refine(
  ({ metrics, lowerIsBetter = [], primaryMetric }) => {
    const names = Object.keys(metrics);
    const ranking =
      primaryMetric ?? (names.length === 1 ? names[0] : undefined);
    return (
      ranking !== undefined &&
      [ranking, ...lowerIsBetter].every((name) => Object.hasOwn(metrics, name))
    );
  },
  {
    message:
      'primaryMetric and lowerIsBetter must name baseline metrics, and primaryMetric is required with more than one metric',
  }
);

const experimentLinkFields = {
  evalRunIds: ExperimentEvalRunIdsSchema.optional().describe(
    'IDs of eval runs that test this experiment. The runs are the source of truth for what was actually measured.'
  ),
  targetDatasets: ExperimentTargetDatasetsSchema.optional().describe(
    "The datasets the hypothesis is measured on, as eval run dataset selectors: 'factory:<name>@<version>' for organization datasets, '<name>@<version>' or '<org>/<name>@<version>' for public datasets."
  ),
  targetPreset: ExperimentTargetPresetSchema.strict()
    .optional()
    .describe(
      'The evaluation preset the hypothesis is measured with. Requires targetDatasets, including the preset dataset.'
    ),
};

function requireTargetDatasetsForPreset(
  request: { targetDatasets?: string[] | undefined; targetPreset?: unknown },
  context: z.RefinementCtx
) {
  if (
    request.targetPreset !== undefined &&
    request.targetDatasets === undefined
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['targetDatasets'],
      message: 'targetDatasets is required when targetPreset is set',
    });
  }
}

export const ExperimentIdParamsSchema = z
  .object({
    experimentId: ExperimentIdSchema,
  })
  .strict();

export const CreateExperimentRequestSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(EXPERIMENT_TEXT_MAX_LENGTH)
      .describe('Concise human-readable experiment title'),
    hypothesis: z
      .string()
      .trim()
      .min(1)
      .max(EXPERIMENT_TEXT_MAX_LENGTH)
      .describe('Expected result recorded before testing'),
    buildsOn: ExperimentBuildsOnSchema.optional().describe(
      'IDs of earlier experiments this one builds on or reuses ideas from'
    ),
    baseline: CreateExperimentBaselineSchema.optional().describe(
      'Reference result this experiment is compared against'
    ),
    ...experimentLinkFields,
  })
  .strict()
  .superRefine(requireTargetDatasetsForPreset);

export const ConcludeExperimentRequestSchema = z
  .object({
    resultsText: z
      .string()
      .trim()
      .min(1)
      .max(EXPERIMENT_TEXT_MAX_LENGTH)
      .describe('Observed results recorded after testing'),
    resultsUri: z
      .string()
      .trim()
      .min(1)
      .max(EXPERIMENT_TEXT_MAX_LENGTH)
      .url()
      .optional()
      .describe('Optional durable URI for result artifacts'),
    analysis: z
      .string()
      .trim()
      .min(1)
      .max(EXPERIMENT_TEXT_MAX_LENGTH)
      .optional()
      .describe('Optional interpretation of the observed result'),
    metrics: ExperimentMetricsSchema.optional().describe(
      'Observed metric values, keyed by the baseline metric names'
    ),
    ...experimentLinkFields,
  })
  .strict()
  .superRefine(requireTargetDatasetsForPreset);

// Response and stored-data schemas strip unknown keys instead of rejecting
// them, so a reader on an older version accepts fields added later.
export const ExperimentSchema = z.object({
  id: ExperimentIdSchema,
  title: z.string().min(1).max(EXPERIMENT_TEXT_MAX_LENGTH),
  hypothesis: z.string().min(1).max(EXPERIMENT_TEXT_MAX_LENGTH),
  analysis: z.string().min(1).max(EXPERIMENT_TEXT_MAX_LENGTH).nullable(),
  resultsText: z.string().min(1).max(EXPERIMENT_TEXT_MAX_LENGTH).nullable(),
  resultsUri: z
    .string()
    .min(1)
    .max(EXPERIMENT_TEXT_MAX_LENGTH)
    .url()
    .nullable(),
  // Omitted when empty: CLIs released before this schema stripped unknown
  // keys parse it strictly and would reject an unknown key on every
  // experiment.
  buildsOn: ExperimentBuildsOnSchema.optional(),
  evalRunIds: ExperimentEvalRunIdsSchema.optional(),
  targetDatasets: ExperimentTargetDatasetsSchema.optional(),
  targetPreset: ExperimentTargetPresetSchema.optional(),
  baseline: ExperimentBaselineSchema.optional(),
  metrics: ExperimentMetricsSchema.optional(),
  // Omitted unless shared, for the same reason as buildsOn.
  visibility: z.enum(['private', 'shared']).optional(),
  createdBy: z.string().min(1),
  createdAt: z.string().datetime(),
});

/**
 * The client a write to an experiment came from, as that client reported it in
 * its request headers. Each part is omitted when the client did not send it.
 * Validates headers only; stored and returned sources use
 * RecordedExperimentSourceSchema.
 */
export const ExperimentSourceSchema = z.object({
  client: z.nativeEnum(ClientType).optional(),
  clientVersion: z
    .string()
    .max(EXPERIMENT_CLIENT_VERSION_MAX_LENGTH)
    .regex(/^[\w.+-]+$/)
    .optional(),
  sessionId: z
    .string()
    .max(EXPERIMENT_SESSION_ID_MAX_LENGTH)
    .regex(/^[\w-]+$/)
    .optional(),
});

// A source as stored and returned. Every Prem and backend version reads it, and a
// newer one may record a client type or version format this one does not know,
// so known fields are type-checked only.
export const RecordedExperimentSourceSchema = z.object({
  client: z.string().optional(),
  clientVersion: z.string().optional(),
  // Returned only to the experiment's creator: a session ID names private work.
  sessionId: z.string().optional(),
});

const experimentSourceFields = {
  createdFrom: RecordedExperimentSourceSchema.optional().describe(
    'Client that recorded the experiment'
  ),
  concludedFrom: RecordedExperimentSourceSchema.optional().describe(
    'Client that last recorded its outcome'
  ),
};

// A separate shape from ExperimentSchema: released CLIs parse experiments
// strictly, and nearly every new experiment has a source, so only callers that
// ask for sources receive these fields.
export const ExperimentWithSourcesSchema = ExperimentSchema.extend(
  experimentSourceFields
);

export const ExperimentGetQuerySchema = z.object({
  // Only `source` adds fields. Other values are ignored, not rejected, because
  // this GET ignored every query parameter before `include` existed.
  include: z.string().optional(),
});

export const ExperimentListResponseSchema = z.object({
  experiments: z.array(ExperimentSchema).max(RECENT_EXPERIMENT_LIMIT),
});

// The format check alone admits offsets such as +99:99, year 0000 and
// sub-microsecond fractions. Postgres reads offsets up to ±15:59, has no year
// zero and rounds fractions to microseconds (which would move an exclusive
// bound), so all three are rejected here rather than in the query.
const ExperimentSearchInstantSchema = z
  .string()
  .datetime({ offset: true })
  .refine((value) => !value.startsWith('0000'))
  .refine((value) => !/\.\d{7,}/.test(value))
  .refine((value) => {
    const offset = /[+-](\d{2}):?(\d{2})$/.exec(value);
    return !offset || (Number(offset[1]) <= 15 && Number(offset[2]) <= 59);
  });

export const ExperimentSearchQuerySchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(256)
      // PostgreSQL text values cannot contain NUL bytes.
      .refine((query) => !query.includes('\0'))
      .optional(),
    cursor: ExperimentIdSchema.optional(),
    scope: z
      .enum(['mine', 'org'])
      .optional()
      .describe(
        'mine (default) searches your experiments; org also searches experiments other members shared with the organization'
      ),
    // A comma-separated list rather than repeated parameters, so the query
    // stays a flat string record that every hop forwards unchanged. It
    // narrows the scope and never widens it.
    creators: z
      .string()
      .refine((creators) => {
        const ids = creators.split(',');
        return (
          ids.length <= EXPERIMENT_SEARCH_CREATORS_MAX &&
          ids.every(
            (id) => id.length > 0 && id.length <= 256 && !id.includes('\0')
          )
        );
      })
      .optional()
      .describe(
        'Comma-separated creator IDs; returns only experiments one of them created, among those the scope already includes'
      ),
    createdAfter: ExperimentSearchInstantSchema.optional().describe(
      'ISO 8601 timestamp; returns only experiments created at or after it'
    ),
    createdBefore: ExperimentSearchInstantSchema.optional().describe(
      'ISO 8601 timestamp; returns only experiments created before it'
    ),
  })
  .strict();

/**
 * Creators as a client takes them, before names and emails resolve to IDs.
 * Entries are checked one by one rather than as the comma-joined query,
 * because a member name can contain a comma.
 */
export const ExperimentCreatorInputsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(256)
      // PostgreSQL text values cannot contain NUL bytes.
      .refine((creator) => !creator.includes('\0'))
  )
  .min(1)
  .max(EXPERIMENT_SEARCH_CREATORS_MAX);

const ExperimentSearchFiltersSchema = z
  .object({
    creators: z.object({ max: z.number().int().positive() }),
    createdAt: z.object({}),
  })
  .partial()
  .describe(
    'Optional search filters this server accepts; a client sends only the filters listed here'
  );

export const ExperimentSearchResponseSchema = z.object({
  experiments: z.array(ExperimentSchema).max(RECENT_EXPERIMENT_LIMIT),
  nextCursor: ExperimentIdSchema.nullable(),
  // Optional because a server that predates it omits it; clients then offer no
  // optional filters.
  filters: ExperimentSearchFiltersSchema.optional(),
});

// Servers emit the schemas above. Readers on another version (the CLI reading
// the backend, the backend reading Prem) parse with these instead: known fields
// are type-checked only, so a newer server can raise limits or relax formats
// without older readers reporting a successful write as a schema failure.
const ExperimentMetricsClientResponseSchema = z.record(z.string(), z.number());

export const ExperimentClientResponseSchema = z.object({
  id: z.string(),
  title: z.string(),
  hypothesis: z.string(),
  analysis: z.string().nullable(),
  resultsText: z.string().nullable(),
  resultsUri: z.string().nullable(),
  buildsOn: z.array(z.string()).optional(),
  evalRunIds: z.array(z.string()).optional(),
  targetDatasets: z.array(z.string()).optional(),
  targetPreset: z.object({ id: z.string(), name: z.string() }).optional(),
  baseline: z
    .object({
      experimentId: z.string().optional(),
      metrics: ExperimentMetricsClientResponseSchema,
      lowerIsBetter: z.array(z.string()).optional(),
      primaryMetric: z.string().optional(),
    })
    .optional(),
  metrics: ExperimentMetricsClientResponseSchema.optional(),
  // Servers emit only 'shared' today; a new value needs older readers updated first.
  visibility: z.enum(['private', 'shared']).optional(),
  createdBy: z.string(),
  createdAt: z.string(),
});

export const ExperimentWithSourcesClientResponseSchema =
  ExperimentClientResponseSchema.extend(experimentSourceFields);

export const ExperimentListClientResponseSchema = z.object({
  experiments: z.array(ExperimentClientResponseSchema),
});

export const ExperimentSearchClientResponseSchema = z.object({
  experiments: z.array(ExperimentClientResponseSchema),
  nextCursor: z.string().nullable(),
  // Lists only the filters this build accepts, so parsing drops any filter a
  // newer Prem advertises that this backend would still reject.
  filters: z
    .object({
      creators: z.object({ max: z.number() }).optional(),
      createdAt: z.object({}).optional(),
    })
    .optional(),
});
