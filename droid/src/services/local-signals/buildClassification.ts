import { z, type ZodType } from 'zod';

import {
  EvidenceConfidence,
  EvidenceConfidenceSchema,
  ExpertiseLevel,
  ExpertiseLevelSchema,
  FrictionCategorySchema,
  FrictionSeverity,
  FrictionSeveritySchema,
  IntentSuccessLabel,
  IntentSuccessLabelSchema,
  OtherArtifactKind,
  OtherArtifactKindSchema,
  ProcessCompliance,
  ProcessComplianceSchema,
  SessionIntent,
  SessionIntentSchema,
  LocalSignalsClassificationSchema,
  LocalSignalsExpertiseResultSchema,
  LocalSignalsFrictionResultSchema,
  SUB_INTENTS_BY_INTENT,
  LOCAL_SIGNALS_FRICTION_OWNER_BY_CATEGORY,
  LOCAL_SIGNALS_TEXT_MAX_CHARS,
  LOCAL_SIGNALS_LIST_MAX_ITEMS,
  LOCAL_SIGNALS_DOCUMENTS_MAX_ITEMS,
  LOCAL_SIGNALS_OTHER_ARTIFACTS_MAX_ITEMS,
  LOCAL_SIGNALS_SHARE_MAX,
  LOCAL_SIGNALS_SIGNAL_STRENGTH_MAX,
  WorkedOnDocumentKindSchema,
} from '@factory/common/api/v0/local-signals';
import { logWarn } from '@factory/logging';
import {
  asPositiveIntegerOrNull,
  coerceAdditionalArtifacts,
  hasRubricResultShape,
  LOCAL_SIGNALS_DEGRADED_OUTCOME,
} from '@factory/utils/signals';

import type { ClassificationBuildInput } from '@/services/local-signals/types';

import type {
  LocalSignalsClassification,
  LocalSignalsExpertiseResult,
  LocalSignalsFrictionResult,
  LocalSignalsOtherArtifact,
  SubIntent,
  WorkedOnDocumentKind,
} from '@factory/common/api/v0/local-signals';

interface RawClassification {
  primaryIntent?: string;
  subIntent?: string | null;
  specificIntent?: string | null;
  isPartOfPr?: boolean;
  prUrl?: string | null;
  prRepository?: string | null;
  prNumber?: number | string | null;
  additionalPrs?: unknown;
  linearTicket?: string | null;
  linearTicketUrl?: string | null;
  jiraTicket?: string | null;
  jiraTicketUrl?: string | null;
  additionalTickets?: unknown;
  repoIssueUrl?: string | null;
  documentsWorkedOn?: unknown;
  documentUrl?: string | null;
  documentTitle?: string | null;
  notionPageUrl?: string | null;
  otherArtifacts?: unknown;
  intentSuccess?: string;
  requestFulfillment?: string;
  processCompliance?: string;
  evidenceConfidence?: string;
  summary?: string;
  rationale?: string;
  completedRequirements?: unknown;
  missingRequirements?: unknown;
  processIssues?: unknown;
  visibilityLimits?: unknown;
}

/**
 * The classifier model routinely returns near-miss enum values — an unknown
 * label, or a sub-intent valid for a different intent. We coerce each axis to a
 * schema-valid value so one bad field never discards the whole classification.
 */
function coerceEnum<T>(schema: ZodType<T>, raw: unknown, fallback: T): T {
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : fallback;
}

function coerceSubIntent(
  raw: string | null | undefined,
  intent: SessionIntent
): SubIntent | null {
  if (raw == null) return null;
  const allowed: readonly string[] =
    (SUB_INTENTS_BY_INTENT as Record<string, readonly string[]>)[intent] ?? [];
  return allowed.includes(raw) ? (raw as SubIntent) : null;
}

/** Clamp to the schema's per-string bound so coercion output always validates. */
function clampText(value: string): string {
  return value.length > LOCAL_SIGNALS_TEXT_MAX_CHARS
    ? value.slice(0, LOCAL_SIGNALS_TEXT_MAX_CHARS)
    : value;
}

function coerceStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string')
    .slice(0, LOCAL_SIGNALS_LIST_MAX_ITEMS)
    .map(clampText);
}

/**
 * Trimmed, or null for non-strings and whitespace-only strings: a padded or
 * blank identifier/URL/title from the model is noise, not evidence, and the
 * warehouse joins on these values verbatim.
 */
function asStringOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? clampText(trimmed) : null;
}

/**
 * Coerce the model's `documentsWorkedOn` array to schema-valid enum values:
 * unknown kinds are dropped, duplicates removed (order preserved), and the
 * result capped. Empty or non-array input coerces to null ("no documents
 * worked on") rather than failing the classification.
 */
function coerceDocumentsWorkedOn(raw: unknown): WorkedOnDocumentKind[] | null {
  if (!Array.isArray(raw)) return null;
  const kinds: WorkedOnDocumentKind[] = [];
  for (const entry of raw) {
    if (kinds.length >= LOCAL_SIGNALS_DOCUMENTS_MAX_ITEMS) break;
    const parsed = WorkedOnDocumentKindSchema.safeParse(entry);
    if (parsed.success && !kinds.includes(parsed.data)) {
      kinds.push(parsed.data);
    }
  }
  return kinds.length > 0 ? kinds : null;
}

/**
 * Coerce the model's `otherArtifacts` array to schema-valid entries. An entry
 * without a non-empty string `url` is dropped entirely — a visible URL is
 * what qualifies a catch-all artifact as evidence-anchored — while an unknown
 * `kind` coerces to `other` so a near-miss label never discards a real
 * artifact. Empty or non-array input coerces to null.
 */
function coerceOtherArtifacts(
  raw: unknown
): LocalSignalsOtherArtifact[] | null {
  if (!Array.isArray(raw)) return null;
  const artifacts: LocalSignalsOtherArtifact[] = [];
  for (const entry of raw) {
    if (artifacts.length >= LOCAL_SIGNALS_OTHER_ARTIFACTS_MAX_ITEMS) break;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const record = entry as { kind?: unknown; url?: unknown; title?: unknown };
    const url = asStringOrNull(record.url);
    if (url === null) continue;
    artifacts.push({
      kind: coerceEnum(
        OtherArtifactKindSchema,
        record.kind,
        OtherArtifactKind.Other
      ),
      url,
      title: asStringOrNull(record.title),
    });
  }
  return artifacts.length > 0 ? artifacts : null;
}

/**
 * Best-effort extraction of the classifier's JSON object. Returns `null`
 * (rather than throwing) when the response contains no parseable object so the
 * caller can degrade gracefully instead of failing — the model occasionally
 * returns prose-only or truncated output.
 */
function extractJson(
  text: string,
  input?: ClassificationBuildInput
): Record<string, unknown> | null {
  let parsed: Record<string, unknown> | null = null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end >= start) {
    try {
      parsed = JSON.parse(text.slice(start, end + 1)) as Record<
        string,
        unknown
      >;
    } catch {
      // JSON parser errors can contain classifier text. Keep the existing
      // fallback, but never send the error or its message to telemetry.
    }
  }
  // A reply without its rubric's defining field graded nothing; the builders
  // still fall back to defaults, but the diagnostic must not call it healthy.
  if (input && (!parsed || !hasRubricResultShape(input.rubricId, parsed))) {
    logWarn(
      '[LocalSignals] parse result',
      {
        type: 'local-signals',
        source: 'live',
        stage: 'parse',
        outcome: LOCAL_SIGNALS_DEGRADED_OUTCOME,
        reason: input.triggerReason,
        rubricId: input.rubricId,
        sessionId: input.sessionId,
        length: text.length,
      },
      { skipDiskLogging: true }
    );
  }
  return parsed;
}

const PairedFrictionResultSchema = LocalSignalsFrictionResultSchema.omit({
  rubricId: true,
  rubricVersion: true,
  model: true,
  variant: true,
});

const PairedExpertiseResultSchema = LocalSignalsExpertiseResultSchema.omit({
  rubricId: true,
  rubricVersion: true,
  model: true,
  variant: true,
});

const PairedClassificationOutputSchema = z.object({
  frictionResult: PairedFrictionResultSchema,
  expertiseResult: PairedExpertiseResultSchema,
});

/**
 * Validates both members of a paired classifier response before either
 * production builder can apply its standalone malformed-output defaults.
 */
export function parsePairedClassificationOutput(text: string):
  | {
      frictionText: string;
      expertiseText: string;
    }
  | undefined {
  const parsed = extractJson(text);
  const result = PairedClassificationOutputSchema.safeParse(parsed);
  if (!result.success) return undefined;
  return {
    frictionText: JSON.stringify(result.data.frictionResult),
    expertiseText: JSON.stringify(result.data.expertiseResult),
  };
}

/**
 * Parses the classifier's raw JSON text, coerces each field to a schema-valid
 * value, stamps rubric provenance (`rubricId`/`version`/`model`/`variant`) from
 * the active rubric set, then validates against the shared contract schema.
 */
export function buildClassificationFromModelOutput(
  input: ClassificationBuildInput
): LocalSignalsClassification {
  const { text, model, variant, rubricId, rubricVersion, options } = input;
  const parsed = extractJson(text, input);
  const raw = (parsed ?? {}) as RawClassification;

  const primaryIntent = coerceEnum(
    SessionIntentSchema,
    raw.primaryIntent,
    SessionIntent.Other
  );

  const { additionalPrs, additionalTickets } = coerceAdditionalArtifacts(
    parsed ?? {},
    options
  );

  const candidate = {
    rubricId,
    rubricVersion,
    model,
    variant,
    primaryIntent,
    subIntent: coerceSubIntent(raw.subIntent, primaryIntent),
    specificIntent: asStringOrNull(raw.specificIntent),
    isPartOfPr: raw.isPartOfPr === true,
    prUrl: asStringOrNull(raw.prUrl),
    prRepository: asStringOrNull(raw.prRepository),
    prNumber: asPositiveIntegerOrNull(raw.prNumber),
    additionalPrs,
    linearTicket: asStringOrNull(raw.linearTicket),
    linearTicketUrl: asStringOrNull(raw.linearTicketUrl),
    jiraTicket: asStringOrNull(raw.jiraTicket),
    jiraTicketUrl: asStringOrNull(raw.jiraTicketUrl),
    additionalTickets,
    repoIssueUrl: asStringOrNull(raw.repoIssueUrl),
    documentsWorkedOn: coerceDocumentsWorkedOn(raw.documentsWorkedOn),
    documentUrl: asStringOrNull(raw.documentUrl),
    documentTitle: asStringOrNull(raw.documentTitle),
    notionPageUrl: asStringOrNull(raw.notionPageUrl),
    otherArtifacts: coerceOtherArtifacts(raw.otherArtifacts),
    intentSuccess: coerceEnum(
      IntentSuccessLabelSchema,
      raw.intentSuccess,
      IntentSuccessLabel.Partial
    ),
    requestFulfillment: coerceEnum(
      IntentSuccessLabelSchema,
      raw.requestFulfillment,
      IntentSuccessLabel.Partial
    ),
    processCompliance: coerceEnum(
      ProcessComplianceSchema,
      raw.processCompliance,
      ProcessCompliance.Ok
    ),
    evidenceConfidence: coerceEnum(
      EvidenceConfidenceSchema,
      raw.evidenceConfidence,
      EvidenceConfidence.Low
    ),
    summary: typeof raw.summary === 'string' ? clampText(raw.summary) : '',
    rationale:
      typeof raw.rationale === 'string' ? clampText(raw.rationale) : '',
    completedRequirements: coerceStringArray(raw.completedRequirements),
    missingRequirements: coerceStringArray(raw.missingRequirements),
    processIssues: coerceStringArray(raw.processIssues),
    visibilityLimits: coerceStringArray(raw.visibilityLimits),
  };

  return LocalSignalsClassificationSchema.parse(candidate);
}

interface RawFrictionFinding {
  indicators?: unknown;
  description?: unknown;
  severity?: unknown;
  category?: unknown;
  relatedEventIds?: unknown;
}

/**
 * Parses the friction rubric's raw JSON output into a provenance-stamped,
 * contract-valid friction result. Coerces each finding's fields to
 * schema-valid values (like the intent builder) so a single near-miss field
 * can't discard the whole result, stamps each categorized finding's owner,
 * drops findings with no description or no cited message, and bounds the
 * finding count. Degrades to an empty result when the model returns
 * no parseable object.
 */
export function buildFrictionResultFromModelOutput(
  input: ClassificationBuildInput
): LocalSignalsFrictionResult {
  const { text, model, variant, rubricId, rubricVersion } = input;
  const parsed = extractJson(text, input);
  const rawFindings = Array.isArray(parsed?.friction) ? parsed.friction : [];

  const friction = rawFindings
    .slice(0, LOCAL_SIGNALS_LIST_MAX_ITEMS)
    .map((entry) => {
      const finding = (entry ?? {}) as RawFrictionFinding;
      const parsedCategory = FrictionCategorySchema.safeParse(finding.category);
      const category = parsedCategory.success ? parsedCategory.data : null;
      const owner = category
        ? LOCAL_SIGNALS_FRICTION_OWNER_BY_CATEGORY[category]
        : null;
      return {
        indicators: coerceStringArray(finding.indicators),
        description:
          typeof finding.description === 'string'
            ? clampText(finding.description)
            : '',
        severity: coerceEnum(
          FrictionSeveritySchema,
          finding.severity,
          FrictionSeverity.Low
        ),
        // An unknown category is omitted rather than coerced to `other`, so
        // reports can tell a model that chose `other` from one that chose
        // nothing valid.
        ...(category ? { category } : {}),
        ...(owner ? { owner } : {}),
        relatedEventIds: coerceStringArray(finding.relatedEventIds),
      };
    })
    // A finding with no description carries no signal, and one that cites no
    // message cannot be checked against the transcript (uncited findings were
    // mostly noise in calibration); drop both so they don't inflate the result.
    .filter(
      (finding) =>
        finding.description.length > 0 && finding.relatedEventIds.length > 0
    );

  const candidate = {
    rubricId,
    rubricVersion,
    model,
    variant,
    friction,
  };

  return LocalSignalsFrictionResultSchema.parse(candidate);
}

interface RawExpertiseResult {
  expertiseLevel?: unknown;
  planningShareUser?: unknown;
  executionShareUser?: unknown;
  successSignalStrength?: unknown;
  failureSignalStrength?: unknown;
  evidenceConfidence?: unknown;
  rationale?: unknown;
}

/**
 * Coerce a model-provided numeric field into a schema-valid bounded integer:
 * numbers and numeric strings are rounded then clamped into [0, max]; anything
 * else falls back. Keeps a near-miss value (e.g. 70.4 or "70") from discarding
 * the whole result, matching the enum-coercion philosophy above.
 */
function coerceBoundedInt(raw: unknown, max: number, fallback: number): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.round(value)));
}

/**
 * Parses the expertise rubric's raw JSON output into a provenance-stamped,
 * contract-valid expertise result. Coerces each axis to a schema-valid value
 * so one near-miss field never discards the whole result. Degraded defaults
 * are deliberately neutral and self-flagging: mid-scale expertise and shares,
 * zero signal strengths (0 = "no signal", the honest reading of unparseable
 * output), and Low evidence confidence so consumers can filter them out.
 */
export function buildExpertiseResultFromModelOutput(
  input: ClassificationBuildInput
): LocalSignalsExpertiseResult {
  const { text, model, variant, rubricId, rubricVersion } = input;
  const parsed = extractJson(text, input);
  const raw = (parsed ?? {}) as RawExpertiseResult;

  const candidate = {
    rubricId,
    rubricVersion,
    model,
    variant,
    expertiseLevel: coerceEnum(
      ExpertiseLevelSchema,
      raw.expertiseLevel,
      ExpertiseLevel.Intermediate
    ),
    planningShareUser: coerceBoundedInt(
      raw.planningShareUser,
      LOCAL_SIGNALS_SHARE_MAX,
      LOCAL_SIGNALS_SHARE_MAX / 2
    ),
    executionShareUser: coerceBoundedInt(
      raw.executionShareUser,
      LOCAL_SIGNALS_SHARE_MAX,
      LOCAL_SIGNALS_SHARE_MAX / 2
    ),
    successSignalStrength: coerceBoundedInt(
      raw.successSignalStrength,
      LOCAL_SIGNALS_SIGNAL_STRENGTH_MAX,
      0
    ),
    failureSignalStrength: coerceBoundedInt(
      raw.failureSignalStrength,
      LOCAL_SIGNALS_SIGNAL_STRENGTH_MAX,
      0
    ),
    evidenceConfidence: coerceEnum(
      EvidenceConfidenceSchema,
      raw.evidenceConfidence,
      EvidenceConfidence.Low
    ),
    rationale:
      typeof raw.rationale === 'string' ? clampText(raw.rationale) : '',
  };

  return LocalSignalsExpertiseResultSchema.parse(candidate);
}
