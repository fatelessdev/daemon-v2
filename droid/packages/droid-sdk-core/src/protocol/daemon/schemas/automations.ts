import z from 'zod';

import {
  AutomationCreationSource,
  DaemonDroidMethod,
  SlackAutomationSessionPrivacy,
} from './enums';
import {
  ModelFallbackReasonSchema,
  ModelFallbackSchema,
} from '../../models/schemas';
import { JsonRpcBaseRequestSchema } from '../../shared';
import { filterInvalidArrayEntries } from '../../shared/schemas';

/**
 * Mirrors `AutomationTemplateId` in `@factory/common/automations`; the two
 * must carry identical members so values read from HEARTBEAT.md and
 * automation docs type-check across the daemon boundary.
 */
export enum AutomationTemplateId {
  CodeReview = 'code-review',
  Qa = 'qa',
  Wiki = 'wiki',
  SecurityAudit = 'security-audit',
  CodeWalkthrough = 'code-walkthrough',
  Triage = 'triage',
  IncidentResponse = 'incident-response',
  TicketToPr = 'ticket-to-pr',
  PrReviewer = 'pr-reviewer',
  DailyStatusDigest = 'daily-status-digest',
  CodeHealth = 'code-health',
  MeetingNotesSync = 'meeting-notes-sync',
  ErrorTriage = 'error-triage',
  SlackDigest = 'slack-digest',
  SlackBugFixer = 'slack-bug-fixer',
  ChannelQa = 'channel-qa',
  SlackTicketFiler = 'slack-ticket-filer',
  AlertResponder = 'alert-responder',
  CiFailureTriage = 'ci-failure-triage',
  NewIssueInvestigator = 'new-issue-investigator',
  ReviewCommentFixer = 'review-comment-fixer',
  TestCoverage = 'test-coverage',
  DocsRefresh = 'docs-refresh',
}

export enum AutomationPrivacyLevel {
  Private = 'private',
  Organization = 'organization',
}

export enum AutomationRunType {
  Create = 'create',
  Run = 'run',
}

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
   * `hostId` of the machine whose daemon last synced this automation's files
   * (backend-merged entries only; see the v0 Automation schema). Lets clients
   * detect that the current machine owns an orphaned doc's files.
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
      /** Session id of the run the daemon started. */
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

const AutomationRunRecordSchema = z.object({
  runId: z.string(),
  automationId: z.string(),
  type: z.nativeEnum(AutomationRunType).optional().catch(undefined),
  status: z.string(),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  durationMs: z.number().optional(),
  errorMessage: z.string().optional(),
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
