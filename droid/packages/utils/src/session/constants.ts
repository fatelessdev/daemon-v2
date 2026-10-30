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

export const MALFORMED_JSONL_LINE_WARNING =
  'Skipping malformed JSONL line in session file';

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

/**
 * Start of a foreground Task result's first line, which names the child
 * session so the parent can resume it.
 */
export const TASK_RESULT_SESSION_ID_PREFIX = 'session_id: ';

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

/** The All Sessions Type each Missions 2.0 role adds on top of its bucket. */
export const SESSIONS_TABLE_MISSION_ROLE_TYPES: Record<
  MissionV2SessionKind,
  SessionsTableTypeFilter
> = {
  [MissionV2SessionKind.Orchestrator]:
    SessionsTableTypeFilter.MissionOrchestrator,
  [MissionV2SessionKind.Agent]: SessionsTableTypeFilter.MissionAgent,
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
