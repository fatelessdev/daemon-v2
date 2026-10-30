import { z } from 'zod';

import {
  LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS,
  LOCAL_SIGNALS_DOCUMENTS_MAX_ITEMS,
  LOCAL_SIGNALS_EXPERTISE_RUBRIC_VERSION,
  LOCAL_SIGNALS_FRICTION_RUBRIC_VERSION,
  LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS,
  LOCAL_SIGNALS_INTENT_COMPLETENESS_RUBRIC_VERSION,
  LOCAL_SIGNALS_LIST_MAX_ITEMS,
  LOCAL_SIGNALS_OTHER_ARTIFACTS_MAX_ITEMS,
  LOCAL_SIGNALS_SHARE_MAX,
  LOCAL_SIGNALS_SIGNAL_STRENGTH_MAX,
  LOCAL_SIGNALS_TEXT_MAX_CHARS,
} from './constants';
import {
  EvidenceConfidence,
  ExpertiseLevel,
  FrictionCategory,
  FrictionOwner,
  FrictionSeverity,
  IntentSuccessLabel,
  OtherArtifactKind,
  ProcessCompliance,
  SessionIntent,
  SubIntent,
  WorkedOnDocumentKind,
} from './enums';
import { IntegrationType } from '../../../integrations/enums';

/**
 * What caused a localSignals classification pass over the current context window.
 * All triggers are client-initiated. `session_end` fires once as the session
 * closes (exit, clear, logout, daemon close).
 */
export const LocalSignalsTriggerReasonSchema = z.enum([
  'compaction',
  'todo_completion',
  'session_end',
]);

/**
 * Top-level session intent taxonomy, aligned 1:1 with the warehouse
 * `primary_intent` (see {@link SessionIntent}).
 */
export const SessionIntentSchema = z.nativeEnum(SessionIntent);

/**
 * Allowed sub-intents per primary intent, mirroring cuvier's `SUB_INTENTS`
 * map. Intents not listed here always take a null sub-intent.
 */
export const SUB_INTENTS_BY_INTENT = Object.freeze({
  code_generation: [
    SubIntent.Feature,
    SubIntent.BugFix,
    SubIntent.Refactor,
    SubIntent.TestWriting,
    SubIntent.Migration,
    SubIntent.SecurityFix,
  ],
  debugging: [
    SubIntent.ErrorDiagnosis,
    SubIntent.Performance,
    SubIntent.FlakyTest,
  ],
  code_review: [SubIntent.Review, SubIntent.AddressFeedback],
  devops: [SubIntent.CiCd, SubIntent.Infrastructure, SubIntent.Environment],
  data: [
    SubIntent.Query,
    SubIntent.Visualization,
    SubIntent.Pipeline,
    SubIntent.Ml,
    SubIntent.Analysis,
  ],
} as const satisfies Partial<
  Record<z.infer<typeof SessionIntentSchema>, readonly SubIntent[]>
>);

/** Union of every valid sub-intent value across all intents (see {@link SubIntent}). */
const SubIntentSchema = z.nativeEnum(SubIntent);

/** Three-way outcome label shared by intentSuccess and requestFulfillment. */
export const IntentSuccessLabelSchema = z.nativeEnum(IntentSuccessLabel);

/** Whether workflow / format / tool / posting constraints held. */
export const ProcessComplianceSchema = z.nativeEnum(ProcessCompliance);

/** Confidence in the visible transcript evidence (see {@link EvidenceConfidence}). */
export const EvidenceConfidenceSchema = z.nativeEnum(EvidenceConfidence);

/** Severity of a friction finding (see {@link FrictionSeverity}). */
export const FrictionSeveritySchema = z.nativeEnum(FrictionSeverity);

/** Primary cause of a friction finding (see {@link FrictionCategory}). */
export const FrictionCategorySchema = z.nativeEnum(FrictionCategory);

/** Owner a friction category rolls up to (see {@link FrictionOwner}). */
const FrictionOwnerSchema = z.nativeEnum(FrictionOwner);

/** Task-specific user expertise on the 5-point scale (see {@link ExpertiseLevel}). */
export const ExpertiseLevelSchema = z.nativeEnum(ExpertiseLevel);

/** Document kind the session worked on (see {@link WorkedOnDocumentKind}). */
export const WorkedOnDocumentKindSchema = z.nativeEnum(WorkedOnDocumentKind);

/** Provider kind of an `otherArtifacts` entry (see {@link OtherArtifactKind}). */
export const OtherArtifactKindSchema = z.nativeEnum(OtherArtifactKind);

/**
 * The one issue tracker Local Signals attributes tickets to: the org's single
 * active tracker in the served classifier config, the tracker context the
 * classifier is told about, and the `tracker` of an `additionalTickets`
 * entry. Values are the integration slugs, which are also the warehouse
 * strings a reader unnests into `linear_ticket` / `jira_ticket`.
 */
export const LocalSignalsIssueTrackerSchema = z.enum([
  IntegrationType.LINEAR,
  IntegrationType.JIRA,
]);

/**
 * A reference to one pull request: the primary `prUrl`/`prRepository`/
 * `prNumber` slot and each `additionalPrs` entry share this shape, each
 * field nullable, so a warehouse reader can unnest the array into rows keyed
 * exactly as the primary slot is. The parser drops an entry that has neither
 * a URL nor a number and one that repeats the primary slot; the schema does
 * not re-derive those rules.
 */
export const LocalSignalsPrRefSchema = z.object({
  url: z.string().max(LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS).nullable(),
  repository: z.string().max(LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS).nullable(),
  number: z.number().int().positive().nullable(),
});

/**
 * A reference to one tracker ticket, as `additionalTickets` lists them.
 * `tracker` is explicit because the primary slots encode the tracker in the
 * field name; `key` is the bare id (never a URL) and `url` is the issue URL
 * only when literally visible, mirroring the primary pair.
 */
export const LocalSignalsTicketRefSchema = z.object({
  tracker: LocalSignalsIssueTrackerSchema,
  key: z.string().max(LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS),
  url: z.string().max(LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS).nullable(),
});

/**
 * One catch-all worked-on artifact: a bounded provider kind plus the artifact
 * URL as literally seen in the transcript. `url` is required — an artifact
 * with no visible URL carries no canonicalizable evidence and never qualifies.
 * Downstream serving must gate/rebuild the URL per kind (AUT-1582 link
 * safety); nothing here is safe to render as-is.
 */
export const LocalSignalsOtherArtifactSchema = z.object({
  kind: OtherArtifactKindSchema,
  url: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  title: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS).nullable().optional(),
});

/**
 * Rubric provenance stamped onto every classification so each row is
 * traceable to the exact in-repo rubric module + A/B variant + model.
 */
export const LocalSignalsRubricProvenanceSchema = z.object({
  rubricId: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  // Each concrete rubric schema pins its own default (see the intent/friction
  // members below), so this base field carries no default of its own and every
  // member self-describes its version.
  rubricVersion: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  model: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  variant: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS).nullable().optional(),
});

/**
 * Validates that `subIntent` belongs to `primaryIntent` (mirrors cuvier's
 * SUB_INTENTS map). Shared by the bare result schema and the
 * provenance-stamped classification schema.
 */
function refineSubIntent(
  val: {
    primaryIntent: z.infer<typeof SessionIntentSchema>;
    subIntent: string | null;
  },
  ctx: z.RefinementCtx
): void {
  if (val.subIntent == null) return;
  const byIntent: Partial<
    Record<z.infer<typeof SessionIntentSchema>, readonly string[]>
  > = SUB_INTENTS_BY_INTENT;
  const allowed: readonly string[] = byIntent[val.primaryIntent] ?? [];
  if (!allowed.includes(val.subIntent)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['subIntent'],
      message: `subIntent "${val.subIntent}" is not valid for intent "${val.primaryIntent}"`,
    });
  }
}

/**
 * Combined intent + completion judgment produced by the classifier. Adapted
 * from the data-eng `intent_completeness` signal (schemas copied, not imported,
 * to keep this contract decoupled from `@factory/signal-core`), but widened to
 * the full session intent taxonomy. Assesses intent-specific completion
 * separately from literal request fulfillment and process compliance.
 */
const boundedList = z
  .array(z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS))
  .max(LOCAL_SIGNALS_LIST_MAX_ITEMS);

const IntentCompletenessResultBase = z.object({
  primaryIntent: SessionIntentSchema,
  subIntent: SubIntentSchema.nullable(),
  specificIntent: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS).nullable(),
  isPartOfPr: z.boolean().optional(),
  prUrl: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS).nullable().optional(),
  prRepository: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  // Multi-artifact arrays (rubric 3.3.0): every further PR / ticket the
  // session worked on beyond the single primary slots. Optional+nullable so
  // pre-bump clients (which omit them) and clients with the rubric's
  // `multipleArtifacts` option turned off keep validating; null means the
  // session worked on at most one.
  additionalPrs: z
    .array(LocalSignalsPrRefSchema)
    .max(LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS)
    .nullable()
    .optional(),
  linearTicket: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  linearTicketUrl: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  // Work-artifact fields (rubric 3.0.0, AUT-1582). All optional+nullable so
  // 2.0.0 docs and pre-bump clients keep parsing; every populated value means
  // the artifact was the object or objective of the session's work, never a
  // read-only input.
  jiraTicket: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  jiraTicketUrl: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  additionalTickets: z
    .array(LocalSignalsTicketRefSchema)
    .max(LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS)
    .nullable()
    .optional(),
  repoIssueUrl: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  documentsWorkedOn: z
    .array(WorkedOnDocumentKindSchema)
    .max(LOCAL_SIGNALS_DOCUMENTS_MAX_ITEMS)
    .nullable()
    .optional(),
  documentUrl: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  documentTitle: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  notionPageUrl: z
    .string()
    .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
    .nullable()
    .optional(),
  otherArtifacts: z
    .array(LocalSignalsOtherArtifactSchema)
    .max(LOCAL_SIGNALS_OTHER_ARTIFACTS_MAX_ITEMS)
    .nullable()
    .optional(),
  intentSuccess: IntentSuccessLabelSchema,
  requestFulfillment: IntentSuccessLabelSchema,
  processCompliance: ProcessComplianceSchema,
  evidenceConfidence: EvidenceConfidenceSchema,
  summary: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  rationale: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  completedRequirements: boundedList,
  missingRequirements: boundedList,
  processIssues: boundedList,
  visibilityLimits: boundedList,
});

/**
 * Structured result produced by the classifier and persisted by the client:
 * the combined intent-completeness judgment stamped with rubric provenance.
 */
export const LocalSignalsClassificationSchema =
  LocalSignalsRubricProvenanceSchema.merge(IntentCompletenessResultBase)
    // Lock provenance to the intent rubric so an intent-shaped payload can't
    // claim another rubric's id and get mis-keyed on persistence (the doc id is
    // scoped by rubricId), and default an omitted version to the intent one.
    .merge(
      z.object({
        rubricId: z.literal('intent_completeness'),
        rubricVersion: z
          .string()
          .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
          .default(LOCAL_SIGNALS_INTENT_COMPLETENESS_RUBRIC_VERSION),
      })
    )
    .superRefine((val, ctx) => refineSubIntent(val, ctx));

/**
 * A single friction finding. A full copy of the server-side friction signal's
 * finding shape (`signal-core/src/signals/friction.ts`: indicators,
 * description, severity, category, relatedEventIds), copied rather than
 * imported to keep this contract decoupled from `@factory/signal-core`. It adds
 * `owner`, derived from `category`, and makes one local-signals redaction
 * change: the verbatim `citations` block is dropped so no raw
 * excerpt/quote ever leaves the client. `relatedEventIds` reference serialized
 * message ids (opaque, not user content).
 */
const LocalSignalsFrictionFindingSchema = z.object({
  indicators: boundedList,
  description: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  severity: FrictionSeveritySchema,
  // Optional because results persisted before friction rubric 1.3.0 carry no
  // category or owner; `.catch` keeps an older reader from failing on a value
  // added later.
  category: FrictionCategorySchema.optional().catch(undefined),
  owner: FrictionOwnerSchema.optional().catch(undefined),
  relatedEventIds: boundedList,
});

/**
 * Friction result produced by the friction rubric and persisted by the client:
 * an array of findings stamped with rubric provenance. A distinct signal type
 * from intent-completeness (own `rubricId`), keyed independently downstream.
 */
export const LocalSignalsFrictionResultSchema =
  LocalSignalsRubricProvenanceSchema.merge(
    z.object({
      // Lock provenance to the friction rubric: a mislabeled payload can't be
      // persisted under another rubric's scope (which shares the doc-id key),
      // and an omitted version stamps the friction default, not the intent one.
      rubricId: z.literal('friction'),
      rubricVersion: z
        .string()
        .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
        .default(LOCAL_SIGNALS_FRICTION_RUBRIC_VERSION),
      friction: z
        .array(LocalSignalsFrictionFindingSchema)
        .max(LOCAL_SIGNALS_LIST_MAX_ITEMS),
    })
  );

/** Integer percentage share of decisions attributed to the user. */
const decisionShare = z.number().int().min(0).max(LOCAL_SIGNALS_SHARE_MAX);

/** Integer evidence-signal strength: 0 (no signal) to 5 (multiple hard signals). */
const signalStrength = z
  .number()
  .int()
  .min(0)
  .max(LOCAL_SIGNALS_SIGNAL_STRENGTH_MAX);

/**
 * Expertise + collaboration result produced by the `expertise`
 * rubric and persisted by the client. Adapts the measurable concepts from
 * Anthropic's "Agentic coding and persistent returns to expertise" framework
 * to a single per-window judgment: the user's task-specific expertise level,
 * the user's share of planning vs execution decisions, and how strong the
 * verifiable success/failure evidence is. A distinct signal type from
 * intent-completeness (own `rubricId`), keyed independently downstream.
 */
export const LocalSignalsExpertiseResultSchema =
  LocalSignalsRubricProvenanceSchema.merge(
    z.object({
      // Lock provenance to the expertise rubric: a mislabeled payload can't be
      // persisted under another rubric's scope (which shares the doc-id key),
      // and an omitted version stamps the expertise default.
      rubricId: z.literal('expertise'),
      rubricVersion: z
        .string()
        .max(LOCAL_SIGNALS_TEXT_MAX_CHARS)
        .default(LOCAL_SIGNALS_EXPERTISE_RUBRIC_VERSION),
      expertiseLevel: ExpertiseLevelSchema,
      planningShareUser: decisionShare,
      executionShareUser: decisionShare,
      successSignalStrength: signalStrength,
      failureSignalStrength: signalStrength,
      evidenceConfidence: EvidenceConfidenceSchema,
      rationale: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
    })
  );

/**
 * Any persisted local-signals classification: the intent-completeness
 * judgment, a friction result, or an expertise result. Members are
 * disambiguated by their required fields (`primaryIntent` vs `friction` vs
 * `expertiseLevel`) and literal `rubricId`s, so the union resolves
 * unambiguously.
 */
export const LocalSignalsClassificationUnionSchema = z.union([
  LocalSignalsClassificationSchema,
  LocalSignalsFrictionResultSchema,
  LocalSignalsExpertiseResultSchema,
]);

/**
 * Identifies the slice of conversation that was classified, used for
 * idempotent persistence keyed on (triggerReason, messageRange).
 */
export const LocalSignalsMessageRangeSchema = z.object({
  startMessageId: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS).nullable(),
  endMessageId: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS),
  messageCount: z.number().int().nonnegative(),
  // The serialized window exceeded LOCAL_SIGNALS_MESSAGE_MAX_CHARS and was
  // head+tail clamped before classification, so the result judged an elided
  // transcript. Optional (absent = not truncated) so pre-flag clients keep
  // validating; consumers can segment result quality by this flag.
  truncated: z.boolean().optional(),
});

/**
 * Deterministic collaboration metrics computed client-side from the classified
 * window (no LLM involved): counts of user prompts, assistant tool-call
 * actions, and assistant output characters. Together they give the
 * actions-per-prompt and output-per-prompt measures from the Anthropic
 * "returns to expertise" framework; consumers derive the ratios so the raw
 * counts stay exact. Content-free by construction (counts only).
 */
export const LocalSignalsWindowMetricsSchema = z
  .object({
    userPromptCount: z.number().int().nonnegative(),
    assistantActionCount: z.number().int().nonnegative(),
    assistantOutputChars: z.number().int().nonnegative(),
  })
  .strict();

/** Request body for `POST /api/v0/sessions/[sessionId]/local-signals`. */
export const PersistLocalSignalsRequestSchema = z
  .object({
    triggerReason: LocalSignalsTriggerReasonSchema,
    messageRange: LocalSignalsMessageRangeSchema,
    classifiedAt: z.string().datetime(),
    classification: LocalSignalsClassificationUnionSchema,
    // Optional so pre-metrics clients keep validating.
    windowMetrics: LocalSignalsWindowMetricsSchema.optional(),
    droidVersion: z.string().max(LOCAL_SIGNALS_TEXT_MAX_CHARS).optional(),
  })
  .strict();

/** The annotation keeps rubric provenance in its shared envelope, not in the result. */
export const LocalSignalsIntentAnnotationPayloadSchema =
  IntentCompletenessResultBase.extend({
    windowMetrics: LocalSignalsWindowMetricsSchema.optional(),
  }).superRefine(refineSubIntent);
export const LocalSignalsFrictionAnnotationPayloadSchema =
  LocalSignalsFrictionResultSchema.omit({
    rubricId: true,
    rubricVersion: true,
    model: true,
    variant: true,
  }).extend({ windowMetrics: LocalSignalsWindowMetricsSchema.optional() });
export const LocalSignalsExpertiseAnnotationPayloadSchema =
  LocalSignalsExpertiseResultSchema.omit({
    rubricId: true,
    rubricVersion: true,
    model: true,
    variant: true,
  }).extend({ windowMetrics: LocalSignalsWindowMetricsSchema.optional() });

/**
 * Response of `GET /api/v0/sessions/[sessionId]/local-signals`: per rubric id,
 * the end message ids of slices already classified for the session (live or
 * Signals Async, plus its fork parent's), so the client starts after them
 * instead of classifying them again.
 */
export const LocalSignalsCoverageResponseSchema = z.object({
  coveredEndMessageIds: z.record(z.string(), z.array(z.string())),
});
