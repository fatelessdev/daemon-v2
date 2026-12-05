import z from 'zod';

/**
 * Zod schemas for agent-readiness report uploads.
 *
 * The `report` and `apps` maps are keyed by agent-authored strings. Firestore
 * builds a FieldPath per field name on write and rejects an empty segment at
 * any depth ("Element at index 0 should not be an empty string."), so an empty
 * key would 500 the whole write. These schemas DROP empty-string keys (rather
 * than rejecting the upload) and normalize each value to its declared shape,
 * which strips any unexpected nested content that could smuggle an empty key.
 */

const SignalEvaluationSchema = z.object({
  numerator: z.number().nullable(),
  denominator: z.number(),
  rationale: z.string(),
});

const AppDescriptionSchema = z.object({
  description: z.string(),
});

const ModelUsedSchema = z.object({
  id: z.string(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'off']),
});

/**
 * Builds a record schema that removes empty-string keys before validating each
 * value against `valueSchema`. Empty keys are dropped (not rejected) because
 * they originate from agent-generated content, so a stray key should not fail
 * the entire report upload.
 */
function recordDroppingEmptyKeys<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.preprocess(
    (input) =>
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(
            Object.entries(input).filter(([key]) => key.length > 0)
          )
        : input,
    z.record(z.string(), valueSchema)
  );
}

const ReadinessReportSchema = recordDroppingEmptyKeys(SignalEvaluationSchema);

const ReadinessAppsSchema = recordDroppingEmptyKeys(AppDescriptionSchema);

/**
 * Application time in epoch milliseconds within the JavaScript Date range.
 * Wire reads accept any finite value a newer writer sends; this bound applies
 * where a stored or local value is interpreted as a date.
 */
export const ReadinessApplicationTimeSchema = z
  .number()
  .finite()
  .min(-8_640_000_000_000_000)
  .max(8_640_000_000_000_000)
  .nullable();

/**
 * Request body for POST /api/organization/agent-readiness-reports.
 */
export const AgentReadinessReportUploadSchema = z.object({
  repoUrl: z.string().min(1),
  sessionId: z.string().min(1),
  report: ReadinessReportSchema,
  apps: ReadinessAppsSchema.optional(),
  commitHash: z.string().optional(),
  branch: z.string().optional(),
  hasLocalChanges: z.boolean().optional(),
  hasNonRemoteCommits: z.boolean().optional(),
  modelUsed: ModelUsedSchema.optional(),
  droidVersion: z.string().optional(),
});
