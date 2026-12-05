import z from 'zod';

import { AutomationRunOutcomeStatusSchema } from '../../droid';
import {
  ModelFallbackReasonSchema,
  ModelFallbackSchema,
} from '../../models/schemas';
import { JsonRpcBaseRequestSchema, wireRole } from '../../shared';
import {
  filterInvalidArrayEntries,
  UnknownKindVariantSchema,
  unknownKindVariant,
  withUnknownVariant,
} from '../../shared/schemas';
import {
  AutomationCreationSource,
  AutomationPrivacyLevel,
  AutomationRunType,
  AutomationTemplateId,
  DaemonDroidMethod,
  SlackAutomationSessionPrivacy,
} from './enums';

// LIST_AUTOMATIONS - discover automations from the filesystem
const DaemonListAutomationsRequestParamsSchema = z.object({
  basePath: z.string().optional(),
});

export const DaemonListAutomationsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_AUTOMATIONS),
    params: DaemonListAutomationsRequestParamsSchema,
  });

export const AutomationEntrySchema = z.object({
  /** Directory name slug (e.g. "health-check"). Kept as `id` because protocol rules forbid renaming required fields. */
  id: z.string(),
  /** Stable UUID from HEARTBEAT.md frontmatter, used for backend/Firestore sync. */
  uuid: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  prompt: z.string().optional(),
  status: z.string(),
  schedule: z.string().optional(),
  model: z.string().optional(),
  /** Optional reasoning effort for run sessions (loose string; clamped to the model's supported efforts at run time). */
  reasoningEffort: z.string().optional(),
  tags: z.array(z.string()).optional(),
  nextRunAt: z.string().optional(),
  lastRunAt: z.string().optional(),
  /** Terminal status of the last run (daemon-written to memory/state.json). Drives Software Factory health (`lastRunStatus === Success`). */
  lastRunStatus: z.string().optional(),
  isValid: z.boolean(),
  path: z.string(),
  /** Template this automation was created from (e.g. `triage`), parsed from HEARTBEAT.md frontmatter. Drives Software Factory SDLC-stage categorization. */
  templateId: z.nativeEnum(AutomationTemplateId).optional().catch(undefined),
  privacyLevel: z.string().optional(),
  /** Run-session privacy from HEARTBEAT.md frontmatter (loose string; absent = private). */
  sessionPrivacy: z.string().optional(),
  createdBy: z
    .object({
      name: z.string(),
      email: z.string().optional(),
      avatarUrl: z.string().optional(),
    })
    .optional(),
  forkedFrom: z.string().optional(),
  /** Optional project directory the automation runs from (HEARTBEAT.md frontmatter). */
  workingDirectory: z.string().optional(),
  /**
   * Existing session every run is delivered into (HEARTBEAT.md frontmatter).
   * Clients read it back after a create: a daemon that predates the field
   * drops it and creates an ordinary automation instead.
   */
  targetSessionId: z.string().optional(),
  /** Present when the automation targets a remote computer. */
  computerId: z.string().optional(),
  /**
   * Present when the automation targets an execution template (a Computer is
   * provisioned per run) instead of a persistent computer. Backend-merged
   * entries only; a file-backed local automation never carries one. Without
   * it a merged row has no run target at all and clients misclassify it as a
   * local automation whose files this daemon should hold.
   */
  executionTemplateId: z.string().optional(),
  /** Display name of `executionTemplateId`, resolved by the backend at read time. */
  executionTemplateName: z.string().optional(),
  /**
   * Owning machine of the automation: `LOCAL_MACHINE_ID` for the local
   * daemon's own automations, or the computer's id for a computer daemon.
   * The source of truth for whether an automation is local vs. remote
   * (`computerId` cannot distinguish them because BYOM-registered local
   * machines stamp a `computerId` on local automations too).
   */
  machineId: z.string().optional(),
  /**
   * `hostId` of the machine that owns this local automation and is the only
   * one to run it (backend-merged entries only; see the v0 Automation
   * schema). Lets clients detect that the current machine owns an orphaned
   * doc's files.
   */
  hostId: z.string().optional(),
  /** Software Factory workstream id (memory/state.json), when the automation was created by a workstream. */
  workstreamId: z.string().optional(),
  /**
   * Backend-persisted setup lifecycle for computer automations (mirrors
   * `AutomationSetupState`). Carried through the daemon wire so desktop
   * clients can render the creating/waiting state even when the owning
   * computer is disconnected and the backend copy is shadowed by the
   * daemon-merged entry. Listed in `DAEMON_AUTHORITATIVE_AUTOMATION_ENTRY_FIELDS`:
   * clients take it from this entry as-is and no longer backfill it from
   * the discarded backend copy, so a daemon that omits it (pre-#18335)
   * renders the automation without a setup state. String-typed so a future
   * state does not break older clients.
   */
  setupState: z.string().optional(),
});

/**
 * A deferScaffold setup the daemon is tracking via its durable pending-setup
 * marker (survives daemon restarts). Only non-complete setups are reported:
 * a completed setup is conveyed by the automation appearing in `automations`
 * with its files on disk, at which point the marker is retired.
 */
export const AutomationPendingSetupSchema = z.object({
  /** Backend automation UUID (Firestore doc id) the setup session owns. */
  automationUuid: z.string(),
  /** Droid session performing the setup, when known. */
  sessionId: z.string().optional(),
  /**
   * Daemon-evaluated setup state. Level-based, computed at read time from
   * files on disk, session liveness, and the session's working state:
   * `creating` (session live, working), `needs_input` (session live, blocked
   * on AskUser), `failed` (session gone before the scaffold completed).
   * String-typed so a future state does not break older clients; values
   * mirror `AutomationSetupState`.
   */
  state: z.string(),
  /** ISO timestamp the setup session was registered. */
  startedAt: z.string().optional(),
});

export const DaemonListAutomationsResultSchema = z.object({
  automations: filterInvalidArrayEntries(AutomationEntrySchema),
  /**
   * In-flight deferScaffold setups on this daemon (see
   * `AutomationPendingSetupSchema`). Absent from pre-fix daemons and when no
   * setup is pending.
   */
  pendingSetups: z.array(AutomationPendingSetupSchema).optional(),
});

// Skills carried on scaffold-writing requests (create/fork/run-ensure). One
// entry per `skills/<name>/` directory, sourced from the backend's mirrored
// content docs. `content` is absent for entries that never synced (binary or
// oversized files mirror metadata only); the daemon skips writing those.
export const AutomationScaffoldSkillFileSchema = z.object({
  /** URL-safe encoding (encodeURIComponent) of the path relative to the skill directory. */
  fileId: z.string(),
  /** Raw file content; absent when the mirror holds metadata only. */
  content: z.string().optional(),
  /** sha256 hex of the raw file bytes; verified before the daemon writes. */
  fingerprint: z.string(),
});

export const AutomationScaffoldSkillSchema = z.object({
  /** Skill directory name under `skills/`. */
  name: z.string(),
  /** SKILL.md content; when absent the whole skill is skipped. */
  content: z.string().optional(),
  /** sha256 hex of the raw SKILL.md bytes; verified before the daemon writes. */
  fingerprint: z.string(),
  /** The skill's files other than SKILL.md. */
  supportingFiles: z.array(AutomationScaffoldSkillFileSchema).optional(),
});

// RUN_AUTOMATION - resolve automation metadata so frontend can create a session.
// For local automations: reads HEARTBEAT.md from filesystem.
// For computer automations: fetches from backend API when computerId is present.
const DaemonRunAutomationRequestParamsSchema = z.object({
  automationId: z.string(),
  /** Directory name of the automation (e.g. "health-check"). Preferred over automationId. */
  automationDirName: z.string().optional(),
  basePath: z.string().optional(),
  /** When set, fetches the automation from the backend API instead of local filesystem. */
  computerId: z.string().optional(),
  /**
   * Skills to write when the run-time ensure rebuilds a missing scaffold from
   * the Firestore backup. Ignored when the automation directory already
   * exists on disk.
   */
  skills: z.array(AutomationScaffoldSkillSchema).optional(),
  /**
   * Memory files to write when the run-time ensure rebuilds a missing
   * scaffold from the Firestore mirror. Ignored when the automation directory
   * already exists on disk.
   */
  memoryFiles: z.array(AutomationScaffoldSkillFileSchema).optional(),
  /**
   * Set when the automation runs on a fresh Computer provisioned from an
   * execution template for every run, so nothing on this disk outlives the
   * run and the cloud copy of its memory is the source of truth. The daemon
   * records it in the automation's state so the run's memory tools edit the
   * cloud copy through the backend instead of the local files.
   */
  executionTemplateBacked: z.boolean().optional(),
});

export const DaemonRunAutomationRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.RUN_AUTOMATION),
    params: DaemonRunAutomationRequestParamsSchema,
  }
);

/**
 * Aliases of the canonical fallback schemas in `protocol/models`, kept under
 * their original exported names so the protocol manifest sees no removal.
 * Nothing about the shape is automation- or daemon-specific; new code should
 * import `ModelFallbackSchema` from `protocol/models` directly.
 */
// eslint-disable-next-line factory/constants-file-organization -- protocol-manifest name stability
export const AutomationModelFallbackReasonSchema = ModelFallbackReasonSchema;
// eslint-disable-next-line factory/constants-file-organization -- protocol-manifest name stability
export const AutomationModelFallbackSchema = ModelFallbackSchema;

export const DaemonRunAutomationResultSchema = z.object({
  prompt: z.string(),
  automationName: z.string(),
  /** UUID from HEARTBEAT.md frontmatter (falls back to directory name if no UUID) */
  automationId: z.string(),
  /** Workstream linkage; clients omit generic visual-generation instructions. */
  workstreamId: z.string().optional(),
  /** Template this automation was created from, when known. */
  templateId: z.nativeEnum(AutomationTemplateId).optional().catch(undefined),
  cwd: z.string(),
  /**
   * The model to run on. Omitted when the automation pins no model, and also
   * when its configured model could not be resolved on this machine, in which
   * case `modelFallback` explains the omission and the run uses the daemon
   * default.
   */
  model: z.string().optional(),
  /**
   * Set when the automation's configured model was dropped because it does not
   * resolve on this machine. The run still proceeds on the daemon default;
   * callers surface this so the substitution is not silent.
   */
  modelFallback: ModelFallbackSchema.optional(),
  /** Optional reasoning effort for the run session. */
  reasoningEffort: z.string().optional(),
  /**
   * Run-session privacy resolved from the automation's config (loose string;
   * absent = private). Lets run dispatchers map `team` to an org-visible
   * session doc without a separate backend read.
   */
  sessionPrivacy: z.string().optional(),
  /** Present when the automation targets a remote computer. */
  computerId: z.string().optional(),
  /**
   * System-reminder block mapping scaffold-relative paths (VISUAL.html,
   * memory/, reports/) to the automation directory. Present only when the
   * automation's configured `workingDirectory` makes `cwd` differ from the
   * automation directory. Already embedded at the start of `prompt`; exposed
   * separately for consumers that build their own run prompt instead of
   * using `prompt` (e.g. the backend computer-run workflow).
   */
  scaffoldReminder: z.string().optional(),
});

// DISPATCH_AUTOMATION_RUN
const DaemonDispatchAutomationRunRequestParamsSchema = z.object({
  /** Automation UUID (HEARTBEAT.md frontmatter `id`) or directory name. */
  automationId: z.string(),
  basePath: z.string().optional(),
  /**
   * What started the run, stamped on its session tag and outcome record.
   * Absent means `manual` (the run endpoint); `automation` is a chain
   * dispatch and must carry the two source ids below.
   */
  triggerSource: z.enum(['manual', 'automation']).optional(),
  /** Chain lineage: the automation whose run ending started this one. */
  sourceAutomationId: z.string().optional(),
  /** Chain lineage: the source run that ended. */
  sourceRunId: z.string().optional(),
  /**
   * Chain dispatch only: the dispatcher's rendering of the source run's
   * outcome and output, for the daemon to fence after the target's own
   * instructions as untrusted data (the way the backend's run workflow
   * renders a webhook payload). Sent only when the target takes upstream
   * context and only to daemons from
   * `DISPATCH_AUTOMATION_RUN_CONTEXT_PROTOCOL_VERSION` on; an older daemon's
   * non-strict schema would drop it silently. Customer content: never
   * logged.
   */
  triggerContext: z.string().optional(),
  /**
   * Chain dispatch only: display name of the source automation, for the
   * run's intro line. Sent with `triggerContext` under the same gate.
   */
  sourceAutomationName: z.string().optional(),
  /**
   * Chain dispatch only: the dispatcher's receipt for its reservation of the
   * target, stamped on the run's session tag so the backend's session-status
   * writers can release the reservation on the dispatcher's behalf, fenced.
   * An older daemon's non-strict schema drops it; the reservation then
   * lapses on its own when the dispatch goes unanswered.
   */
  reservationId: z.string().optional(),
});

export const DaemonDispatchAutomationRunRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.DISPATCH_AUTOMATION_RUN),
    params: DaemonDispatchAutomationRunRequestParamsSchema,
  });

export const DaemonDispatchAutomationRunErrorCodeSchema = z.enum([
  'not_found',
  'already_running',
  'dispatch_failed',
]);

export const DaemonDispatchAutomationRunResultSchema = z.discriminatedUnion(
  'success',
  [
    z.object({
      success: z.literal(true),
      /** The run's own new session, or a shared-session run's target session. */
      sessionId: z.string(),
    }),
    z.object({
      success: z.literal(false),
      error: z.object({
        code: DaemonDispatchAutomationRunErrorCodeSchema,
        message: z.string(),
      }),
    }),
  ]
);

// PAUSE_AUTOMATION
const DaemonPauseAutomationRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  basePath: z.string().optional(),
});

export const DaemonPauseAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.PAUSE_AUTOMATION),
    params: DaemonPauseAutomationRequestParamsSchema,
  });

export const DaemonPauseAutomationResultSchema = z.object({
  success: z.boolean(),
  automationId: z.string(),
  status: z.string(),
  error: z.string().optional(),
});

// RESUME_AUTOMATION
const DaemonResumeAutomationRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  basePath: z.string().optional(),
});

export const DaemonResumeAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RESUME_AUTOMATION),
    params: DaemonResumeAutomationRequestParamsSchema,
  });

export const DaemonResumeAutomationResultSchema = z.object({
  success: z.boolean(),
  automationId: z.string(),
  status: z.string(),
  error: z.string().optional(),
});

// GET_AUTOMATION_HISTORY
const DaemonGetAutomationHistoryRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
  basePath: z.string().optional(),
});

export const DaemonGetAutomationHistoryRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_AUTOMATION_HISTORY),
    params: DaemonGetAutomationHistoryRequestParamsSchema,
  });

/**
 * A user's change of a run's outcome, as run history shows it next to the
 * changed outcome. Shared with the backend run history API
 * (`@factory/common/api/v0/automations`), so the daemon and the backend name
 * the recorded outcome in one vocabulary: `success` or `failure`, as
 * `outcome` on the same row does.
 */
export const AutomationRunOutcomeOverrideSummarySchema = z.object({
  /**
   * The outcome the run was recorded with, before the change. A plain string
   * so a verdict a newer writer records still reaches the reader, which
   * labels the two it knows and shows any other as reported.
   */
  originalStatus: z.string(),
  /** Opaque label of who changed it: a user id, email, or display name. */
  changedBy: z.string(),
  /** The user's reason for the change. */
  note: z.string().optional(),
});

const AutomationRunRecordSchema = z.object({
  runId: z.string(),
  automationId: z.string(),
  type: z.nativeEnum(AutomationRunType).optional().catch(undefined),
  status: z.string(),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  durationMs: z.number().optional(),
  errorMessage: z.string().optional(),
  /**
   * Machine-readable failure classification (AutomationRunFailureReason) of
   * the recorded failure; absent under a user's change unless the run was
   * recorded as a failure too. A plain string so a reason added by a newer
   * daemon still reaches the client, which maps the codes it knows and keeps
   * the rest as reported.
   */
  failureReason: z.string().optional(),
  isRetry: z.boolean().optional(),
  originalRunId: z.string().optional(),
  /** Droid session that executed this run, when dispatched as a real session. */
  sessionId: z.string().optional(),
  /**
   * Set when this run's configured model was dropped at spawn time. Scheduled
   * runs fire without a caller to receive the run-time result, so the history
   * record is the only place the substitution can surface for them.
   */
  modelFallback: ModelFallbackSchema.optional(),
  /**
   * Delivery state of a run delivered into the automation's shared target
   * session; absent on runs that own their session. Its presence is what
   * tells a client that `sessionId` is the target session, not the run's.
   */
  delivery: z
    .object({
      // A status a newer daemon adds is dropped rather than failing the
      // response; the row stays a shared-session run with an unknown state.
      status: z
        .enum(['pending', 'delivered', 'failed'])
        .optional()
        .catch(undefined),
      /** Failure reason code (AutomationRunFailureReason) when `failed`. */
      reason: z.string().optional(),
    })
    .optional(),
  /**
   * Present when a user changed the run's outcome: `status` already shows
   * the changed outcome, this names the recorded one and who changed it. An
   * override this build cannot read (one missing the fields the indicator
   * needs) drops the indicator rather than failing the history response; a
   * recorded outcome it does not know is kept and shown as reported.
   */
  outcomeOverride:
    AutomationRunOutcomeOverrideSummarySchema.optional().catch(undefined),
});

export const DaemonGetAutomationHistoryResultSchema = z.object({
  automationId: z.string(),
  runs: z.array(AutomationRunRecordSchema),
  totalCount: z.number(),
});

// GET_AUTOMATION_VISUAL
const DaemonGetAutomationVisualRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  basePath: z.string().optional(),
  sessionId: z.string().optional(),
});

export const DaemonGetAutomationVisualRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_AUTOMATION_VISUAL),
    params: DaemonGetAutomationVisualRequestParamsSchema,
  });

export const DaemonGetAutomationVisualResultSchema = z.object({
  automationId: z.string(),
  exists: z.boolean(),
  content: z.string().optional(),
  isStale: z.boolean().optional(),
  s3Url: z.string().optional(),
});

// CREATE_AUTOMATION
const DaemonCreateAutomationRequestParamsSchema = z.object({
  id: z.string(),
  /** Stable backend UUID to persist into memory/state.json (remote scaffolds). */
  uuid: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  /** Instructions for the agent to follow on every run. */
  instructions: z.string().optional(),
  schedule: z.string(),
  /** Optional model ID to use when running this automation. */
  model: z.string().optional(),
  /** Optional reasoning effort to use when running this automation. */
  reasoningEffort: z.string().optional(),
  basePath: z.string().optional(),
  /** Guidance for what the VISUAL.html dashboard should display. */
  visualDescription: z.string().optional(),
  /** Guidance for what the automation should remember across runs. */
  memoryStrategy: z.string().optional(),
  /**
   * Scaffold only: skip the local first-heartbeat run. Used for remote
   * (computer) scaffolds where the run is dispatched by the backend workflow.
   */
  skipFirstRun: z.boolean().optional(),
  /** Create the scaffold with its schedule paused. */
  paused: z.boolean().optional(),
  /** Software Factory workstream id to persist into memory/state.json. */
  workstreamId: z.string().optional(),
  /**
   * Surface the creation originated from (e.g. `cli`, `cli-menu`). Persisted
   * into HEARTBEAT.md frontmatter so the daemon sync can stamp it on the
   * Firestore doc.
   */
  creationSource: z.nativeEnum(AutomationCreationSource).optional(),
  /**
   * Session whose agent is creating the automation. Persisted into
   * HEARTBEAT.md frontmatter so the daemon sync can hand it to the backend,
   * which keeps it only when it creates the record.
   */
  creationSessionId: z.string().optional(),
  /** Skills to write under `skills/` after the scaffold (fork-time push). */
  skills: z.array(AutomationScaffoldSkillSchema).optional(),
  /** Run-session privacy persisted into HEARTBEAT.md frontmatter (absent = private). */
  sessionPrivacy: z.nativeEnum(SlackAutomationSessionPrivacy).optional(),
  /**
   * Tags persisted into HEARTBEAT.md frontmatter; omitted when the automation
   * has none. The daemon sync reports what the file carries and the sync route
   * treats a non-empty list as authoritative, so a scaffold that carries them
   * keeps reporting the set the record was created with.
   */
  tags: z.array(z.string()).optional(),
  /**
   * Record visibility persisted into HEARTBEAT.md frontmatter; omitted when
   * unknown. The sync route preserves the stored value when the file carries no
   * `privacyLevel`, so an omission leaves the record's visibility alone.
   */
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  /**
   * Existing session every run is delivered into, persisted into HEARTBEAT.md
   * frontmatter; omitted means a new session per run. The daemon sync reports
   * it and the backend validates it.
   */
  targetSessionId: z.string().uuid().optional(),
});

export const DaemonCreateAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CREATE_AUTOMATION),
    params: DaemonCreateAutomationRequestParamsSchema,
  });

export const DaemonCreateAutomationResultSchema = z.object({
  success: z.boolean(),
  automationId: z.string().optional(),
  error: z.string().optional(),
});

// UPDATE_AUTOMATION_MODEL - update the model field in HEARTBEAT.md frontmatter
const DaemonUpdateAutomationModelRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  model: z.string().nullable(),
  basePath: z.string().optional(),
});

export const DaemonUpdateAutomationModelRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_AUTOMATION_MODEL),
    params: DaemonUpdateAutomationModelRequestParamsSchema,
  });

export const DaemonUpdateAutomationModelResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// UPDATE_AUTOMATION_PRIVACY - update the privacyLevel and sessionPrivacy
// fields in HEARTBEAT.md frontmatter
const DaemonUpdateAutomationPrivacyRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel),
  /**
   * Run-session privacy to stamp alongside `privacyLevel`. Optional so older
   * daemons stay compatible; when omitted the frontmatter key is left as-is
   * rather than cleared, since only the create-time stamp sets it here.
   */
  sessionPrivacy: z.nativeEnum(SlackAutomationSessionPrivacy).optional(),
  createdBy: z
    .object({
      name: z.string(),
      email: z.string().optional(),
      avatarUrl: z.string().optional(),
    })
    .optional(),
  basePath: z.string().optional(),
});

export const DaemonUpdateAutomationPrivacyRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_AUTOMATION_PRIVACY),
    params: DaemonUpdateAutomationPrivacyRequestParamsSchema,
  });

export const DaemonUpdateAutomationPrivacyResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// UPDATE_AUTOMATION_PROMPT - update the prompt body in HEARTBEAT.md
const DaemonUpdateAutomationPromptRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  prompt: z.string(),
  basePath: z.string().optional(),
});

export const DaemonUpdateAutomationPromptRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_AUTOMATION_PROMPT),
    params: DaemonUpdateAutomationPromptRequestParamsSchema,
  });

export const DaemonUpdateAutomationPromptResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// UPDATE_AUTOMATION_SCHEDULE - update the schedule field in HEARTBEAT.md
// frontmatter. The schedule is normalized into a 5-part UTC cron expression
// server-side via normalizeAutomationScheduleInput.
const DaemonUpdateAutomationScheduleRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  schedule: z.string(),
  basePath: z.string().optional(),
});

export const DaemonUpdateAutomationScheduleRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_AUTOMATION_SCHEDULE),
    params: DaemonUpdateAutomationScheduleRequestParamsSchema,
  });

export const DaemonUpdateAutomationScheduleResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// RENAME_AUTOMATION - update the name field in HEARTBEAT.md frontmatter
const DaemonRenameAutomationRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  newName: z.string(),
  basePath: z.string().optional(),
});

export const DaemonRenameAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RENAME_AUTOMATION),
    params: DaemonRenameAutomationRequestParamsSchema,
  });

export const DaemonRenameAutomationResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// DELETE_AUTOMATION - remove an automation directory
const DaemonDeleteAutomationRequestParamsSchema = z.object({
  automationId: z.string(),
  automationDirName: z.string().optional(),
  basePath: z.string().optional(),
});

export const DaemonDeleteAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.DELETE_AUTOMATION),
    params: DaemonDeleteAutomationRequestParamsSchema,
  });

export const DaemonDeleteAutomationResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// FORK_AUTOMATION - fork a shared automation into the local filesystem
const DaemonForkAutomationRequestParamsSchema = z.object({
  automationId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  schedule: z.string(),
  tags: z.array(z.string()).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  prompt: z.string(),
  forkedFrom: z.string(),
  localDirName: z.string(),
  /** Source automation's skills to write under the fork's `skills/`. */
  skills: z.array(AutomationScaffoldSkillSchema).optional(),
});

export const DaemonForkAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.FORK_AUTOMATION),
    params: DaemonForkAutomationRequestParamsSchema,
  });

export const DaemonForkAutomationResultSchema = z.object({
  success: z.boolean(),
  automationId: z.string().optional(),
  error: z.string().optional(),
});

// APPLY_AUTOMATION_CONFIG - rewrite an existing automation's HEARTBEAT.md so it
// matches the backend (Firestore) record. The backend calls this to push a UI
// edit synchronously to the computer that hosts the automation, so the on-disk
// file (the per-run source of truth) reflects the edit immediately instead of
// waiting for the next run's reconcile. Carries the full editable config so all
// fields (incl. description/tags, which have no per-field RPC) reach the file.
const DaemonApplyAutomationConfigRequestParamsSchema = z.object({
  /** Stable UUID of the automation (matches HEARTBEAT.md frontmatter `id`). */
  automationId: z.string(),
  basePath: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  schedule: z.string(),
  model: z.string().optional(),
  /** Optional reasoning effort. Empty string clears it. */
  reasoningEffort: z.string().optional(),
  prompt: z.string(),
  tags: z.array(z.string()).optional(),
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  /** Run-session privacy. Always written explicitly when provided; absent leaves the frontmatter key untouched. */
  sessionPrivacy: z.nativeEnum(SlackAutomationSessionPrivacy).optional(),
  paused: z.boolean().optional(),
  /** Project directory to run from. Empty string clears it. */
  workingDirectory: z.string().optional(),
  /** Software Factory workstream id. Persisted to memory/state.json when present. */
  workstreamId: z.string().optional(),
});

export const DaemonApplyAutomationConfigRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.APPLY_AUTOMATION_CONFIG),
    params: DaemonApplyAutomationConfigRequestParamsSchema,
  });

// Machine-readable classification of an apply failure so the backend can react
// without string-matching `error`:
// - `local-file-unavailable`: discovery ran successfully and found no valid
//   on-disk automation on this machine. The backend skips the local write and
//   persists to Firestore only; the next run reconciles the file.
// - `discovery-failed`: local discovery itself threw (filesystem/IO error), so
//   the daemon cannot tell whether a file exists. The backend treats this as a
//   hard failure and does not Firestore-only it, since a live on-disk file
//   could still win at run time and drift from Firestore.
// - `apply-failed`: the file exists but the reconcile write failed (permission
//   /IO error, missing/corrupt frontmatter, symlink). The backend surfaces the
//   error and does not Firestore-only it.
export const DaemonApplyAutomationConfigReasonSchema = z.enum([
  'local-file-unavailable',
  'discovery-failed',
  'apply-failed',
]);

export const DaemonApplyAutomationConfigResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
  /** Set only when `success` is false. Absent from pre-fix daemons. */
  reason: DaemonApplyAutomationConfigReasonSchema.optional(),
});

// UPDATE_AUTOMATION - unified edit of a local automation's HEARTBEAT.md from the
// redesigned schedule edit page. Mirrors APPLY_AUTOMATION_CONFIG but is keyed by
// the directory slug (`automationDirName`) like the per-field RPCs and carries
// `workingDirectory`. Every provided field is written; empty-string optional
// fields (description/model/workingDirectory) clear the corresponding key.
const DaemonUpdateAutomationRequestParamsSchema = z.object({
  /** Stable UUID of the automation (matches HEARTBEAT.md frontmatter `id`). */
  automationId: z.string(),
  /** Directory name slug (e.g. "health-check"). Preferred over automationId for path resolution. */
  automationDirName: z.string().optional(),
  basePath: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  schedule: z.string(),
  model: z.string().optional(),
  /** Optional reasoning effort. Empty string clears the frontmatter key. */
  reasoningEffort: z.string().optional(),
  prompt: z.string(),
  tags: z.array(z.string()).optional(),
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  /** Run-session privacy. Always written explicitly when provided; absent leaves the frontmatter key untouched. */
  sessionPrivacy: z.nativeEnum(SlackAutomationSessionPrivacy).optional(),
  paused: z.boolean().optional(),
  workingDirectory: z.string().optional(),
  /** Software Factory workstream id. Persisted to memory/state.json when present. */
  workstreamId: z.string().optional(),
});

export const DaemonUpdateAutomationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_AUTOMATION),
    params: DaemonUpdateAutomationRequestParamsSchema,
  });

export const DaemonUpdateAutomationResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// -----------------------------------------------------------------------------
// Automation memory files, as every store answers for them: the shapes the
// memory API (`@factory/common/api/v0/automations`) and a daemon's own memory
// RPCs share, so a client reads a file the cloud copy lists and one the
// daemon hosting it lists the same way. Each API extends them with what only
// it carries.
// -----------------------------------------------------------------------------

/**
 * What may be done with a memory file. A value this reader does not know
 * reads as read-only, the safe assumption for a file a newer peer protects.
 */
export const AutomationMemoryFileAccessSchema = z
  .enum(['editable', 'read_only'])
  .catch('read_only');

/** One memory file as a store lists it; `path` is posix, relative to `memory/`. */
export const AutomationMemoryFileSchema = wireRole(
  z.object({
    path: z.string(),
    sizeBytes: z.number(),
    /** ISO timestamp of the file's last change. */
    modifiedAt: z.string(),
    access: AutomationMemoryFileAccessSchema,
  }),
  'read'
);

/** One memory file's text as a store serves it, whole. */
export const AutomationMemoryFileReadSchema = wireRole(
  z.object({
    path: z.string(),
    content: z.string(),
    /** Hex sha256 of the whole file; the base a later whole-file write or delete names. */
    sha256: z.string(),
    sizeBytes: z.number(),
    access: AutomationMemoryFileAccessSchema,
  }),
  'read'
);

/** A memory file's text with its version id, as a store answers an edit with it. */
export const AutomationMemoryFileVersionSchema = z.object({
  content: z.string(),
  /** Hex sha256 of the whole text; the base a whole-file write or a delete of it names. */
  sha256: z.string(),
});

/**
 * What a store did with an edit, for the outcome kinds every reader knows.
 * A `conflict` is an answer, not an error: it carries the current file so
 * the caller can redo the edit on top of it. `reason` is read as a plain
 * string so a reason a newer store adds reaches the caller. The file an
 * outcome carries is whole, except from a host daemon whose answer it would
 * not fit: the edit has already landed by then, so `content` is cut and
 * `truncated` set, while `sha256` is always of the whole file.
 */
export const AutomationMemoryEditOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('applied'),
    path: z.string(),
    /** The file after the edit; absent when it was deleted. */
    file: AutomationMemoryFileVersionSchema.optional(),
    truncated: z.boolean().optional(),
    /** One plain sentence per sync limit the memory is over after the edit. */
    warnings: z.array(z.string()),
  }),
  z.object({ kind: z.literal('unchanged'), path: z.string() }),
  z.object({
    kind: z.literal('conflict'),
    path: z.string(),
    reason: z.string(),
    matches: z.number().optional(),
    /** The file as it is; absent when it does not exist or is not text. */
    file: AutomationMemoryFileVersionSchema.optional(),
    truncated: z.boolean().optional(),
  }),
]);

// -----------------------------------------------------------------------------
// Automation memory on a persistent computer. The backend calls these on the
// daemon that hosts an automation's files (a Droid computer, a self-hosted
// computer, or a BYOM-registered desktop) so a user elsewhere reads and edits
// that automation's `memory/` through the disk store, the one write path
// every local edit takes; a run on that computer uses the in-process store,
// never these RPCs. Every result is a discriminated union on `success`; a
// refusal names a code the backend maps to its own status.
// -----------------------------------------------------------------------------

/**
 * Why a memory RPC could not be served. `automation_not_found`: no automation
 * with that cloud id is hosted here. `discovery_failed`: the automation
 * directories could not be read, so it is unknown whether one is. The `path_*`
 * codes are the disk store's path refusals; `too_large` and `binary_file` are
 * its refusals of the file itself (over the bound a file can be read or
 * answered as, or not text); `store_failed` is any other failure of the
 * store (an I/O error, a lock that could not be taken). Each refusal's
 * message is written for the caller. `unreadable_result` is never sent by a
 * daemon: it is what this reader substitutes for an answer it cannot read
 * at all (`UNREADABLE_MEMORY_RPC_RESULT`), kept apart from the daemon's own
 * refusals because a mutation's answer that cannot be read says nothing
 * about whether the mutation was applied.
 */
export const DaemonAutomationMemoryErrorCodeSchema = z.enum([
  'automation_not_found',
  'discovery_failed',
  'path_invalid',
  'path_hidden',
  'path_read_only',
  'too_large',
  'binary_file',
  'store_failed',
  'unreadable_result',
]);

/** A refusal code this reader does not know (a newer daemon's) reads as `store_failed`: the host could not do it. */
const DaemonAutomationMemoryErrorSchema = z.object({
  code: DaemonAutomationMemoryErrorCodeSchema.catch('store_failed'),
  message: z.string(),
});

/**
 * What a memory RPC result reads as when the daemon's answer cannot be read
 * at all (a shape this reader does not know, from a newer daemon): a
 * refusal with its own code rather than a failed parse of the whole
 * response (`docs/api-compatibility.md`). The backend answers it as a
 * failed dependency for a read, and for an edit or a run outcome change as
 * a partial change: the daemon may have committed it before answering.
 */
const UNREADABLE_MEMORY_RPC_RESULT = {
  success: false,
  error: {
    code: 'unreadable_result',
    message: "The host daemon's answer could not be read.",
  },
} as const;

// AUTOMATION_MEMORY_LIST - every memory file of a hosted automation and the
// sync limits its memory is over.
const DaemonAutomationMemoryListRequestParamsSchema = z.object({
  /**
   * The automation's cloud record id, which the daemon matches against the
   * id stamped in its `memory/state.json` and never against a directory
   * name: a record naming another automation's slug must not reach its files.
   */
  automationId: z.string(),
});

export const DaemonAutomationMemoryListRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_MEMORY_LIST),
    params: DaemonAutomationMemoryListRequestParamsSchema,
  });

export const DaemonAutomationMemoryListResultSchema = z
  .discriminatedUnion('success', [
    z.object({
      success: z.literal(true),
      /** Every memory file, in path order; a tree too large to answer is refused as `too_large`. */
      files: filterInvalidArrayEntries(AutomationMemoryFileSchema),
      /** One plain sentence per sync limit the memory is over. */
      warnings: z.array(z.string()),
    }),
    z.object({
      success: z.literal(false),
      error: DaemonAutomationMemoryErrorSchema,
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);

// AUTOMATION_MEMORY_READ - one memory file of a hosted automation.
const DaemonAutomationMemoryReadRequestParamsSchema = z.object({
  automationId: z.string(),
  /** Path under `memory/`. */
  path: z.string(),
});

export const DaemonAutomationMemoryReadRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_MEMORY_READ),
    params: DaemonAutomationMemoryReadRequestParamsSchema,
  });

export const DaemonAutomationMemoryReadResultSchema = z
  .discriminatedUnion('success', [
    z.object({
      success: z.literal(true),
      /**
       * The file, whole; absent when no file exists at the requested path.
       * A file this reader cannot parse fails the whole answer, which reads
       * as `unreadable_result`: a file the host holds must never read as
       * missing.
       */
      file: AutomationMemoryFileReadSchema.optional(),
    }),
    z.object({
      success: z.literal(false),
      error: DaemonAutomationMemoryErrorSchema,
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);

// AUTOMATION_MEMORY_EDIT - apply one edit to a memory file of a hosted
// automation under the disk store's lock.
/** A hex sha256 digest in either case; the engine compares it lowercased. */
const AutomationMemorySha256Schema = z.string().regex(/^[0-9a-f]{64}$/i);

/**
 * One edit of a memory file: the four operations and their fields, defined
 * once for every schema that carries one, with `text` as the schema of each
 * text field. The daemon's wire form takes any string; the API's
 * (`AutomationMemoryEditSchema` in @factory/common, whose type is the
 * engine's `AutomationMemoryEdit`) bounds the texts as its policy. A
 * `write` names the sha256 of the text it was edited from (`baseSha256`)
 * and lands only while the file still has that sha256; without one it is
 * accepted only for a file that does not exist yet.
 */
export function automationMemoryEditSchema<Text extends z.ZodType<string>>(
  text: Text
) {
  return z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('replace'),
      oldText: text,
      newText: text,
      replaceAll: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('write'),
      content: text,
      baseSha256: AutomationMemorySha256Schema.optional(),
      /** Lets the write replace a file larger than one view; refused as `larger_than_one_view` otherwise. */
      rewriteLargeFile: z.boolean().optional(),
    }),
    z.object({ kind: z.literal('append'), content: text }),
    z.object({
      kind: z.literal('delete'),
      /** The sha256 of the text the deleter read; only that version is deleted. */
      baseSha256: AutomationMemorySha256Schema,
    }),
  ]);
}

/**
 * One operation on a path under an automation's `memory/` or `skills/`:
 * the four file edits of {@link automationMemoryEditSchema}, which apply to
 * a file, plus the two that apply only to a skill directory
 * (`skills/<name>`). `create` makes the directory from `files`, each a
 * path relative to it with its content, `SKILL.md` among them; `move`
 * renames it to `destination` (`skills/<new-name>`) and rewrites the
 * frontmatter name to match. A `move`, and a `delete` addressed to a
 * directory, name the directory's sha256 as `baseSha256` (the digest the
 * listing and every read of its files report) and land only while its text
 * files still have it. Defined once for every schema that carries one, with
 * `text` as the schema of each text field and `path` of each path field.
 */
export function automationFileOperationSchema<
  Text extends z.ZodType<string>,
  Path extends z.ZodType<string>,
>(text: Text, path: Path) {
  return z.discriminatedUnion('kind', [
    ...automationMemoryEditSchema(text).options,
    z.object({
      kind: z.literal('create'),
      files: z.array(z.object({ path, content: text })),
    }),
    z.object({
      kind: z.literal('move'),
      destination: path,
      baseSha256: AutomationMemorySha256Schema,
    }),
  ]);
}

/**
 * The wire form of the engine's `AutomationMemoryEdit`
 * (`@factory/utils/automations`); the daemon hands it to the disk store as
 * is, which the one definition of the operations keeps assignable.
 */
export const DaemonAutomationMemoryEditSchema = automationMemoryEditSchema(
  z.string()
);

const DaemonAutomationMemoryEditRequestParamsSchema = z.object({
  automationId: z.string(),
  /** Path under `memory/`. */
  path: z.string(),
  edit: DaemonAutomationMemoryEditSchema,
});

export const DaemonAutomationMemoryEditRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_MEMORY_EDIT),
    params: DaemonAutomationMemoryEditRequestParamsSchema,
  });

/**
 * The edit outcome as the backend reads it: what the store did
 * (`AutomationMemoryEditOutcomeSchema`), or `unknown` for an outcome this
 * reader cannot interpret (a kind a newer daemon added, or a known kind in
 * a shape it does not read), which parses rather than failing the read
 * (`docs/api-compatibility.md`); the backend answers it as a partial change,
 * since the edit may have been applied.
 */
export const DaemonAutomationMemoryEditOutcomeSchema = withUnknownVariant(
  AutomationMemoryEditOutcomeSchema,
  UnknownKindVariantSchema,
  unknownKindVariant
);

export const DaemonAutomationMemoryEditResultSchema = z
  .discriminatedUnion('success', [
    z.object({
      success: z.literal(true),
      outcome: DaemonAutomationMemoryEditOutcomeSchema,
    }),
    z.object({
      success: z.literal(false),
      error: DaemonAutomationMemoryErrorSchema,
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);

// AUTOMATION_RUN_OUTCOME_SET - set or clear a user's outcome override on one
// record of the hosted automation's `memory/runs.json`.
/**
 * Why the daemon refused the change: no automation hosted here, or one of the
 * run-record refusals (`AutomationRunRecordErrorCode` in daemon-core): no
 * record for the run, the run has no terminal status yet, or the file could
 * not be read and was left untouched. `unreadable_result` is this reader's
 * own (see `DaemonAutomationMemoryErrorCodeSchema`).
 */
export const DaemonAutomationRunOutcomeSetErrorCodeSchema = z.enum([
  'automation_not_found',
  'discovery_failed',
  'not_found',
  'in_progress',
  'unreadable',
  'store_failed',
  'unreadable_result',
]);

const DaemonAutomationRunOutcomeSetRequestParamsSchema = z.object({
  automationId: z.string(),
  /** The run's session id, or the run id of a run delivered into a shared session. */
  runId: z.string(),
  /** The override to set, or `null` to clear it and restore the recorded outcome. */
  override: z
    .object({
      status: AutomationRunOutcomeStatusSchema,
      note: z.string().optional(),
    })
    .nullable(),
  /** Opaque label of who changed it: a user id, email, or display name. */
  changedBy: z.string(),
});

export const DaemonAutomationRunOutcomeSetRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_RUN_OUTCOME_SET),
    params: DaemonAutomationRunOutcomeSetRequestParamsSchema,
  });

/**
 * Whether the record was rewritten; the backend's own record is what it
 * answers the caller with. A refusal code this reader does not know reads
 * as `store_failed`; an answer it cannot read at all reads as
 * `unreadable_result`, since the record may have been rewritten.
 */
export const DaemonAutomationRunOutcomeSetResultSchema = z
  .discriminatedUnion('success', [
    z.object({ success: z.literal(true) }),
    z.object({
      success: z.literal(false),
      error: z.object({
        code: DaemonAutomationRunOutcomeSetErrorCodeSchema.catch(
          'store_failed'
        ),
        message: z.string(),
      }),
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);

// -----------------------------------------------------------------------------
// Automation skills and files on a persistent computer. The backend calls
// these on the daemon that hosts an automation's files so a user elsewhere
// reads and changes that automation's `skills/` through the disk store
// (`file-store.ts` in daemon-core), the one path every local edit takes.
// The listing is the skills section's own; the read and the edit address a
// file by automation-relative path and serve either section, with the one
// operation the file tools take (`automationFileOperationSchema`), under the
// same rule as every store: a whole-file write lands only on the sha256 it
// names, a move or a delete of a skill directory only on the directory
// digest it names. Which section a route may reach is the route's rule, not
// the daemon's. A daemon that predates these methods answers them with
// METHOD_NOT_FOUND, which the backend reads as a daemon to update.
// -----------------------------------------------------------------------------

/**
 * Why a skills or file RPC could not be served: the memory codes
 * (`DaemonAutomationMemoryErrorCodeSchema`) plus the file store's refusals
 * of a name a writer picked for a new or moved skill directory
 * (`invalid_name`) and of a file given twice to a create (`duplicate_path`).
 * `unreadable_result` is this reader's own, as for memory.
 */
export const DaemonAutomationFileErrorCodeSchema = z.enum([
  ...DaemonAutomationMemoryErrorCodeSchema.options,
  'invalid_name',
  'duplicate_path',
]);

/** A refusal code this reader does not know (a newer daemon's) reads as `store_failed`: the host could not do it. */
const DaemonAutomationFileErrorSchema = z.object({
  code: DaemonAutomationFileErrorCodeSchema.catch('store_failed'),
  message: z.string(),
});

/** One file under `skills/<skill>/` as the disk store lists it (`AutomationSkillFile` in daemon-core); `path` is relative to the skill directory. */
export const DaemonAutomationSkillFileSchema = z.object({
  path: z.string(),
  sizeBytes: z.number(),
  /** ISO timestamp of the file's last change. */
  modifiedAt: z.string(),
  /** The text's digest; absent for a file that is not text or is past the read bound. */
  sha256: z.string().optional(),
});

/** One skill directory as the disk store lists it (`AutomationSkillEntry` in daemon-core). */
export const DaemonAutomationSkillSchema = z.object({
  /** The skill directory name, which the tools address the skill by (`skills/<name>`). */
  name: z.string(),
  /** The directory's digest over its text files, the `baseSha256` a move or delete names. */
  sha256: z.string(),
  description: z.string().optional(),
  loadedAs: z.string().optional(),
  errors: z.array(z.string()).optional(),
  files: filterInvalidArrayEntries(DaemonAutomationSkillFileSchema),
});

// AUTOMATION_SKILLS_LIST - every skill of a hosted automation and the sync
// limits its skills are over.
const DaemonAutomationSkillsListRequestParamsSchema = z.object({
  /** The automation's cloud record id, matched as the memory RPCs match it. */
  automationId: z.string(),
});

export const DaemonAutomationSkillsListRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_SKILLS_LIST),
    params: DaemonAutomationSkillsListRequestParamsSchema,
  });

export const DaemonAutomationSkillsListResultSchema = z
  .discriminatedUnion('success', [
    z.object({
      success: z.literal(true),
      skills: filterInvalidArrayEntries(DaemonAutomationSkillSchema),
      /** One plain sentence per sync limit the skills are over. */
      warnings: z.array(z.string()),
    }),
    z.object({
      success: z.literal(false),
      error: DaemonAutomationFileErrorSchema,
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);

// AUTOMATION_FILE_READ - one file of a hosted automation, under `memory/` or
// `skills/`, by automation-relative path.
const DaemonAutomationFileReadRequestParamsSchema = z.object({
  automationId: z.string(),
  /** Automation-relative path of the file (`skills/triage/SKILL.md`, `memory/notes.md`). */
  path: z.string(),
});

export const DaemonAutomationFileReadRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_FILE_READ),
    params: DaemonAutomationFileReadRequestParamsSchema,
  });

/**
 * The file as the disk store reads it by automation-relative path
 * (`AutomationFileRead` in daemon-core): the memory read's fields, `path`
 * automation-relative, and for a file of a skill directory the digest of
 * that directory beside its own, the `baseSha256` a move or delete of the
 * directory names.
 */
export const DaemonAutomationFileReadSchema =
  AutomationMemoryFileReadSchema.extend({
    directorySha256: z.string().optional(),
  });

export const DaemonAutomationFileReadResultSchema = z
  .discriminatedUnion('success', [
    z.object({
      success: z.literal(true),
      /** The file, whole; absent when no file exists at the path. A file this reader cannot parse fails the whole answer, as for memory. */
      file: DaemonAutomationFileReadSchema.optional(),
    }),
    z.object({
      success: z.literal(false),
      error: DaemonAutomationFileErrorSchema,
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);

// AUTOMATION_FILE_EDIT - apply one operation to an automation-relative path
// of a hosted automation under the disk store's lock.
/**
 * The wire form of the engine's `AutomationFileOperation`
 * (`@factory/utils/automations`); the daemon hands it to the disk store as
 * is, which the one definition of the operations keeps assignable.
 */
const DaemonAutomationFileOperationSchema = automationFileOperationSchema(
  z.string(),
  z.string()
);

const DaemonAutomationFileEditRequestParamsSchema = z.object({
  automationId: z.string(),
  /** Automation-relative path of the file, or of the skill directory (`skills/<name>`) for `create`, `move`, and a directory `delete`. */
  path: z.string(),
  operation: DaemonAutomationFileOperationSchema,
});

export const DaemonAutomationFileEditRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.AUTOMATION_FILE_EDIT),
    params: DaemonAutomationFileEditRequestParamsSchema,
  });

/** A text file's identity after an operation (`AutomationFileStamp` in the engine): its path relative to the directory, its digest and size. */
export const DaemonAutomationFileStampSchema = z.object({
  path: z.string(),
  sha256: z.string(),
  sizeBytes: z.number(),
});

/**
 * What the disk store did with an operation, for the outcome kinds every
 * reader knows (`AutomationFileOperationResult` in daemon-core): the memory
 * outcome's fields about the automation-relative `path` the operation was
 * on (the directory's for a directory operation, the destination after a
 * move), plus the directory's text files afterwards, or as they stand for a
 * conflict that compared against them (`files`). An answer that would not
 * fit the relay is cut and `truncated` set, since the operation has landed
 * by then: a file's content first, then `files` dropped whole; `sha256`
 * stays the whole file's, and a listing names the files a cut dropped.
 */
export const DaemonAutomationFileOperationKnownOutcomeSchema =
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('applied'),
      path: z.string(),
      /** The file as written; absent when the edit deleted it, and for a directory operation. */
      file: AutomationMemoryFileVersionSchema.optional(),
      truncated: z.boolean().optional(),
      /** Every text file of the directory after a directory operation; empty after a delete. */
      files: z.array(DaemonAutomationFileStampSchema).optional(),
      warnings: z.array(z.string()),
    }),
    z.object({ kind: z.literal('unchanged'), path: z.string() }),
    z.object({
      kind: z.literal('conflict'),
      path: z.string(),
      reason: z.string(),
      matches: z.number().optional(),
      detail: z.string().optional(),
      file: AutomationMemoryFileVersionSchema.optional(),
      truncated: z.boolean().optional(),
      files: z.array(DaemonAutomationFileStampSchema).optional(),
    }),
  ]);

/** The outcome as the backend reads it: a kind above, or `unknown` for one it cannot interpret, which parses rather than failing the read (`docs/api-compatibility.md`). */
const DaemonAutomationFileOperationOutcomeSchema = withUnknownVariant(
  DaemonAutomationFileOperationKnownOutcomeSchema,
  UnknownKindVariantSchema,
  unknownKindVariant
);

export const DaemonAutomationFileEditResultSchema = z
  .discriminatedUnion('success', [
    z.object({
      success: z.literal(true),
      outcome: DaemonAutomationFileOperationOutcomeSchema,
    }),
    z.object({
      success: z.literal(false),
      error: DaemonAutomationFileErrorSchema,
    }),
  ])
  .catch(UNREADABLE_MEMORY_RPC_RESULT);
