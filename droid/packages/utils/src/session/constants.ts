import {
  SessionSidebarKind,
  SessionsTableTypeFilter,
} from '@factory/common/api/sessions';
import {
  MissionV2SessionKind,
  SESSION_TAG_AUTOMATION,
  SESSION_TAG_DATASET_CREATION,
  SESSION_TAG_DATASET_UPDATE,
  SESSION_TAG_EVALUATION_TRIAL,
  SESSION_TAG_EXEC,
  SESSION_TAG_PULL_REQUEST_REVIEW,
  SESSION_TAG_SOFTWARE_FACTORY_REVIEW,
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
} from '@factory/common/session';
import {
  MISSION_MACHINE_SIDECAR_TAG_KEYS,
  SessionOrigin,
} from '@factory/droid-sdk-core/protocol/session';

export const MALFORMED_JSONL_LINE_WARNING =
  'Skipping malformed JSONL line in session file';

/** Metadata owned by typed mission machine edits, not whole-tag replacements. */
export const MISSION_V2_MACHINE_METADATA_KEYS: readonly string[] = [
  'machines',
  'defaultMachineLabel',
  'removedMachines',
  'machinesSeeded',
  ...MISSION_MACHINE_SIDECAR_TAG_KEYS,
];

/**
 * Launch operations in the order they run, used to sequence the optimistic
 * transcript cards for a new worktree session.
 */
export const SESSION_LAUNCH_OPERATION_ORDER = [
  'worktree-creation',
  'origin-pull',
  'worktree-setup-script',
] as const;

export const SESSION_LAUNCH_OPERATION_ID_PREFIX = 'session-launch:';

/**
 * Exact reply the end-of-turn TodoWrite reminder coerces the model into
 * sending when it has no todo update to make. It carries no report content, so
 * harvesting must not treat it as a session's final assistant text.
 */
export const TODO_PLAN_UP_TO_DATE_REPLY = 'Plan is up-to-date.';

/**
 * Id prefix of the rows the CLI writes as harness context: its system
 * reminders, and context a compaction's SessionStart hook returned. Client
 * ingress refuses message ids under it, so a row under it is CLI-authored:
 * compaction trusts the reminders it carries, and no reader takes it for a
 * prompt. The prefix survives model-facing visibility filtering.
 */
export const SYSTEM_REMINDER_MESSAGE_ID_PREFIX =
  '__internal__system-reminder__';

/**
 * Id prefix, inside {@link SYSTEM_REMINDER_MESSAGE_ID_PREFIX}, of the reminder
 * rows whose text the harness wrote in full: fixed wording and values it
 * computed itself, with no file content, tool or hook output, or text a user,
 * repository, client or integration supplied. Its producers opt in by filing
 * a row here, and providers with a developer role receive only these rows in
 * that role; every other reminder row keeps the user role. Client ingress
 * refuses it with the enclosing prefix.
 */
export const HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}harness__`;

/**
 * How many trailing messages to scan when deriving a session's latest
 * activity label. Bounded so always-rendered chrome (collapsed Task rows)
 * never walks a full transcript.
 */
export const SESSION_ACTIVITY_MESSAGE_LOOKBACK = 8;

/**
 * First line of the Task tool result written whenever a subagent is launched
 * in the background. Readers use it to recognize a background launch from the
 * transcript alone.
 */
export const TASK_BACKGROUND_LAUNCH_MARKER = 'Task launched in background.';

/** First line of the prompt a Task sends to start its subagent. */
export const TASK_INVOCATION_PROMPT_HEADING = '# Task Tool Invocation';

/** Lines that frame the parent's assignment inside a Task's subagent prompt. */
export const TASK_PROMPT_BEGIN_MARKER = '---BEGIN TASK FROM PARENT AGENT---';
export const TASK_PROMPT_END_MARKER = '---END TASK FROM PARENT AGENT---';

/** Lines that frame the lead's brief inside a Fusion worker's prompt. */
export const FUSION_BRIEF_BEGIN_MARKER = '---BEGIN BRIEF FROM LEAD---';
export const FUSION_BRIEF_END_MARKER = '---END BRIEF FROM LEAD---';

/**
 * Start of a foreground Task result's first line, which names the child
 * session so the parent can resume it.
 */
export const TASK_RESULT_SESSION_ID_PREFIX = 'session_id: ';

/**
 * Start of the line after `session_id:` that a Fusion-format Task result
 * carries, giving the child's elapsed time.
 */
export const TASK_RESULT_ELAPSED_PREFIX = 'elapsed: ';

/**
 * Line a foreground Task result carries between its `session_id:` line and
 * the child's report. It steers the parent model, not a person reading the
 * report.
 */
export const TASK_RESULT_GUIDANCE =
  'Use this report as the source of record. Continue from it without repeating its searches, reads, or validation. If a concrete gap blocks progress, fill only that gap; resume the child when its retained context is useful, or re-open covered files when you must edit them.';

/**
 * Directory names of the copy every machine keeps of a shared-context space,
 * `<factory dir>/spaces/<spaceId>/{docs,sessions}`. The CLI's space sync
 * lays the copy out with them; a cited path is read back by them.
 */
export const SPACE_MIRROR_DIR_NAMES = {
  spaces: 'spaces',
  docs: 'docs',
  sessions: 'sessions',
} as const;

/**
 * Directory names of a workstream's local shared folder on its machine,
 * `<factory dir>/workstreams/<orchestrator session id>/shared-folder`; a
 * cited path is read back by them.
 */
export const WORKSTREAM_SHARED_FOLDER_DIR_NAMES = {
  workstreams: 'workstreams',
  sharedFolder: 'shared-folder',
} as const;

/**
 * The All Sessions Type each Missions 2.0 role adds on top of its bucket. A
 * top-level session has no Type of its own and stays in its bucket.
 */
export const SESSIONS_TABLE_MISSION_ROLE_TYPES: Record<
  MissionV2SessionKind,
  SessionsTableTypeFilter | undefined
> = {
  [MissionV2SessionKind.Orchestrator]:
    SessionsTableTypeFilter.MissionOrchestrator,
  [MissionV2SessionKind.Agent]: SessionsTableTypeFilter.MissionAgent,
  [MissionV2SessionKind.TopLevel]: undefined,
};

const DATASET_SESSION_TAG_NAMES: ReadonlySet<string> = new Set([
  SESSION_TAG_DATASET_CREATION,
  SESSION_TAG_DATASET_UPDATE,
]);

/**
 * Tags that mark a chat whose embedded composer keeps its draft under the
 * session's own ID: dataset authoring and pull request review.
 */
export const EMBEDDED_DRAFT_SESSION_TAG_NAMES: ReadonlySet<string> = new Set([
  ...DATASET_SESSION_TAG_NAMES,
  SESSION_TAG_PULL_REQUEST_REVIEW,
]);

/** Tags that mark a session as evaluation work: dataset authoring or a task trial. */
export const EVALUATION_SESSION_TAG_NAMES: ReadonlySet<string> = new Set([
  ...DATASET_SESSION_TAG_NAMES,
  SESSION_TAG_EVALUATION_TRIAL,
]);

/** Tags that mark a session as Software Factory work: a workstream worker or review. */
export const SOFTWARE_FACTORY_SESSION_TAG_NAMES: ReadonlySet<string> = new Set([
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
  SESSION_TAG_SOFTWARE_FACTORY_REVIEW,
]);

/**
 * The kinds the sidebar tells apart by tag, in the order it classifies a
 * session: as the first kind it tells apart whose tags the session carries,
 * and as regular when there is none. Prem's list filter reads this list too,
 * so neither side can match a tag the other misses.
 */
export const SESSION_SIDEBAR_KIND_TAGS: readonly {
  readonly kind: Exclude<SessionSidebarKind, SessionSidebarKind.Regular>;
  readonly tagNames: ReadonlySet<string>;
}[] = [
  {
    kind: SessionSidebarKind.CodeReview,
    tagNames: new Set([SESSION_TAG_PULL_REQUEST_REVIEW]),
  },
  {
    kind: SessionSidebarKind.SoftwareFactory,
    tagNames: SOFTWARE_FACTORY_SESSION_TAG_NAMES,
  },
  {
    kind: SessionSidebarKind.Evaluation,
    tagNames: EVALUATION_SESSION_TAG_NAMES,
  },
  {
    kind: SessionSidebarKind.Automation,
    tagNames: new Set([SESSION_TAG_AUTOMATION]),
  },
  { kind: SessionSidebarKind.Exec, tagNames: new Set([SESSION_TAG_EXEC]) },
];

/**
 * User-message sources where the session owner's own connection typed the
 * message. Chat relays are absent: their messages may be another person's.
 */
export const OWNER_TYPED_USER_MESSAGE_SOURCES: ReadonlySet<string> = new Set([
  SessionOrigin.Web,
  SessionOrigin.Desktop,
  SessionOrigin.Ios,
  SessionOrigin.CliTui,
  SessionOrigin.CliExec,
  SessionOrigin.CliAcp,
  SessionOrigin.SessionsApi,
  SessionOrigin.Api,
  SessionOrigin.Sdk,
]);

/**
 * Session origins and platforms whose opening prompts are generated on a
 * person's behalf rather than typed by a human. `SessionOrigin` and
 * `SessionPlatform` share these exact wire values.
 */
export const GENERATED_SESSION_SOURCES: ReadonlySet<string> = new Set([
  SessionOrigin.Automation,
  SessionOrigin.ReadinessRemediation,
  SessionOrigin.ReadinessEvaluation,
  SessionOrigin.WikiGeneration,
  SessionOrigin.WikiCiSetup,
]);

/**
 * The key a top-level session's `mission-v2` tag carries beside its kind. A
 * CLI from before the top-level kind cannot read the tag and rewrites `kind`
 * to orchestrator on load, but it keeps metadata keys it does not know, so
 * this marker survives and lets `restoreTopLevelMissionV2Kind` put the
 * kind back.
 */
export const TOP_LEVEL_MISSION_V2_MARKER = 'topLevel';
