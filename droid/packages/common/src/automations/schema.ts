import { z } from 'zod';

import { SlackAutomationSessionPrivacy } from '../api/v0/automations/enums';
import { AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING } from './constants';
import {
  AutomationCreationSource,
  AutomationPrivacyLevel,
  AutomationTemplateId,
} from './enums';

export const AutomationCreatedBySchema = z.object({
  name: z.string(),
  email: z.string().optional(),
  avatarUrl: z.string().optional(),
});

export type AutomationCreatedBy = z.infer<typeof AutomationCreatedBySchema>;

// Lenient by design: hand-edited or future frontmatter must never make an
// otherwise-valid HEARTBEAT.md unparseable, so unknown values drop to
// undefined instead of failing the parse.
const LenientCreationSource = z.preprocess(
  (val) =>
    typeof val === 'string' &&
    Object.values<string>(AutomationCreationSource).includes(val)
      ? val
      : undefined,
  z.nativeEnum(AutomationCreationSource).optional()
);

// Lenient for the same reason: an unrecognized value must degrade to
// undefined (= private run sessions), never brick the frontmatter parse.
const LenientSessionPrivacy = z.preprocess(
  (val) =>
    typeof val === 'string' &&
    Object.values<string>(SlackAutomationSessionPrivacy).includes(val)
      ? val
      : undefined,
  z.nativeEnum(SlackAutomationSessionPrivacy).optional()
);

// Lenient for the same reason, but format-agnostic: a reader must keep a
// session id written in a format it does not know, or an older daemon would
// drop the binding and sync its removal. The id's format is enforced where
// it is written (the API and the sync route), and a daemon delivers only into
// a session the backend has confirmed. A non-string or empty value drops to
// undefined (= a new session per run).
const LenientSessionId = z.preprocess(
  (val) => (typeof val === 'string' && val.length > 0 ? val : undefined),
  z.string().optional()
);

/**
 * Schema for the on-disk YAML metadata in HEARTBEAT.md frontmatter.
 *
 * This is the flat representation stored between `---` delimiters.
 * Differs from AutomationConfig in that `schedule` is a plain string
 * (e.g. "daily", "0 9 * * 1-5") rather than the runtime
 * `{ cadence: string }` shape.
 */
export const AutomationsHeartbeatSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string(),
  description: z.string().optional(),
  schedule: z.string(),
  model: z.string().optional(),
  // Kept as a loose string (not a ReasoningEffort enum) so hand-edited or
  // future values never make the frontmatter unparseable; the run session
  // clamps unsupported values to the model's default effort.
  reasoningEffort: z.string().optional(),
  workingDirectory: z.string().optional(),
  templateId: z.nativeEnum(AutomationTemplateId).optional(),
  // Ownership is asymmetric: the file can add or replace a non-empty list, but
  // it can never express "no tags" (an empty list parses back to no value), so
  // clearing tags is an API operation and the cloud doc owns it. A sender must
  // also declare `AutomationSyncRequest.reportsFieldPresence` for the sync
  // route to honor the file's tags at all.
  tags: z.array(z.string()).optional(),
  paused: z.boolean().optional(),
  // Record visibility. Deleting this key does not make an automation private:
  // the sync route preserves the stored value when the file omits it, so the
  // file can widen exposure but never narrow it by omission. An explicit
  // demotion is `privacyLevel: private` here, the privacy RPC, or the API.
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  // Privacy of the sessions this automation's runs spawn (absent = private).
  // The file is the source of truth for run dispatch on every path; the cloud
  // doc's triggerConfig.sessionPrivacy is the UI copy kept aligned by the
  // create/edit fan-outs and sync.
  sessionPrivacy: LenientSessionPrivacy,
  createdBy: AutomationCreatedBySchema.optional(),
  forkedFrom: z.string().optional(),
  creationSource: LenientCreationSource,
  // The session whose agent created the automation. Create-only provenance:
  // the sync honors it only when it creates the record, after checking the
  // owner owns the session.
  creationSessionId: LenientSessionId,
  // Existing session every run is delivered into (absent = a new session per
  // run). Carried to the cloud doc by the sync route under the same presence
  // rule as `tags`.
  targetSessionId: LenientSessionId,
});

export type AutomationsHeartbeat = z.infer<typeof AutomationsHeartbeatSchema>;

/**
 * A user's correction of one run's outcome, as the daemon's `runs.json`
 * records carry it under `override` and as the backend mirrors it into the
 * cloud copy of that file, so a run reading the file on a fresh Computer
 * sees what the daemon would have written. `status` is read as a plain
 * string so an override written with a value a newer daemon added survives
 * an older daemon's rewrites of the file; readers narrow it and ignore what
 * they do not know. The daemon persists it with passthrough; a writer
 * composes its own type from these declared fields.
 */
export const AutomationRunOutcomeOverrideFieldsSchema = z.object({
  status: z.string(),
  /** Opaque label of who changed it: a user id, email, or display name. */
  changedBy: z.string(),
  /** ISO timestamp of the change. */
  changedAt: z.string(),
  /** The user's reason for the change, shown next to the indicator. */
  note: z.string().optional(),
});

/** The override's declared fields alone, without the persisted passthrough. */
export type AutomationRunOutcomeOverrideFields = z.infer<
  typeof AutomationRunOutcomeOverrideFieldsSchema
>;

/** Accepted `triggerConfig.maxRunsPerHour` values on create and update. */
export const WebhookMaxRunsPerHourInputSchema = z
  .number()
  .int()
  .min(1)
  .max(AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING);
