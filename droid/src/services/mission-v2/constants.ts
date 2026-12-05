import { MissionV2SessionKind } from '@factory/common/session';
import {
  DROID_TOOL_NAMES,
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_CREATE_TASK,
  TOOL_LLM_ID_DELETE_TASK,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_LIST_TASKS,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_READ_TASK,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_REQUEST_ATTENTION,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SET_PR_AUTOFIX,
  TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX,
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_START_SESSION,
  TOOL_LLM_ID_START_WORKSTREAM,
  TOOL_LLM_ID_UPDATE_TASK,
} from '@factory/droid-sdk-core/protocol/tools';

/**
 * At most this many working or waiting participants of the mission on
 * screen are loaded ahead of being opened.
 */
export const MISSION_PRELOAD_LIMIT = 8;

/**
 * At most this many of the latest idle participants of the mission on screen
 * have the open roster wake their computers and load them ahead of being
 * opened, and at most this many such loads start per roster visit. Each one
 * its daemon has closed starts a worker there.
 */
export const MISSION_IDLE_PRELOAD_LIMIT = 5;

/**
 * At most this many of a mission's agents are read at once for each kind of
 * listing follow-up read, such as their previews or folders.
 */
export const MISSION_AGENT_READ_CONCURRENCY = 4;

/**
 * A folded mission lead in the Droids view whose activity moved lists its
 * agents again, but no sooner than this after the last listing.
 */
export const MISSION_LEAD_AGENTS_RELIST_GAP_MS = 10_000;

/**
 * How often an open PRs tab reads a lead the listing leaves out, for its
 * pull requests; each read is a backend request of its own.
 */
export const MISSION_LEAD_PULL_REQUEST_READ_MS = 10 * 60_000;

/** A mission's stored previews unchanged this long are deleted. */
export const MISSION_PREVIEW_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/**
 * A SpawnAgent still unsettled this long is reported as stalled, once; the
 * roster shows the agent as starting the whole time.
 */
export const MISSION_AGENT_SPAWN_STALL_MS = 60_000;

/**
 * How long an agent's turn waits to read its mission's agent model settings
 * from the orchestrator's machine; past it, the turn runs on its current ones.
 */
export const MISSION_AGENT_SETTINGS_READ_TIMEOUT_MS = 5_000;

/**
 * After a failed or timed-out read of an orchestrator's machine, agents' turns
 * skip that machine this long, so an offline one stalls a turn at most once a
 * minute. A setting changes only on the orchestrator's machine, so the change
 * waits at most this long after the machine is back.
 */
export const MISSION_AGENT_SETTINGS_RETRY_MS = 60_000;

/**
 * Agents' turns reuse a read of an orchestrator's machine this long unless a
 * connection to it is already open. Every read counts as activity there, and
 * a managed computer pauses after 5 idle minutes (checked each minute), so
 * these reads alone never keep the orchestrator's computer awake. A setting
 * change reaches agents elsewhere within this long.
 */
export const MISSION_AGENT_SETTINGS_REUSE_MS = 10 * 60_000;

/**
 * How long an orchestrator's listing of its agents' titles, for renames a
 * person made, may run before it is given up. No request waits on the
 * listing, and the hosted one often takes over a second, so this only bounds
 * how long a hung listing keeps the next from starting.
 */
export const MISSION_AGENT_RENAME_READ_TIMEOUT_MS = 10_000;

/**
 * The workstream tools, by model-facing name, and the Missions 2.0 roles that
 * may call each. The one role rule for both the catalog a session is offered
 * and the execution gate, so a stale catalog or a forged call is refused the
 * same way. Agents report to their orchestrator with SendMessage, and may set
 * PR auto-fix only for pull requests they opened, which SetPrAutofix checks.
 * Agents read tasks and report changes; the orchestrator owns the task
 * record. The orchestrator and agents both write docs, so either can ask the
 * human to look at one. A top-level session reads the user's work, starts
 * sessions and workstreams for them, messages and answers prompts in that
 * work, and chooses which of it to watch. It also spawns, interrupts, renames
 * and archives agents of its own, and keeps tasks for them as an orchestrator
 * does; their turns reach it through its watch list, so they get no
 * SendMessage (see mayCallMissionV2Tool).
 */
export const MISSION_V2_TOOL_CALLERS = {
  [TOOL_LLM_ID_SPAWN_AGENT]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_LIST_AGENTS]: [MissionV2SessionKind.Orchestrator],
  [TOOL_LLM_ID_INTERRUPT_AGENT]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_RENAME_AGENT]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_ARCHIVE_AGENT]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX]: [MissionV2SessionKind.Orchestrator],
  [TOOL_LLM_ID_MESSAGE_USER]: [MissionV2SessionKind.Orchestrator],
  [TOOL_LLM_ID_SEND_MESSAGE]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.Agent,
  ],
  [TOOL_LLM_ID_SET_PR_AUTOFIX]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.Agent,
  ],
  [TOOL_LLM_ID_CREATE_TASK]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_LIST_TASKS]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.Agent,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_READ_TASK]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.Agent,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_UPDATE_TASK]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_DELETE_TASK]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.TopLevel,
  ],
  [TOOL_LLM_ID_REQUEST_ATTENTION]: [
    MissionV2SessionKind.Orchestrator,
    MissionV2SessionKind.Agent,
  ],
  [DROID_TOOL_NAMES.ListSessions]: [MissionV2SessionKind.TopLevel],
  [DROID_TOOL_NAMES.ViewSession]: [MissionV2SessionKind.TopLevel],
  [TOOL_LLM_ID_START_SESSION]: [MissionV2SessionKind.TopLevel],
  [TOOL_LLM_ID_START_WORKSTREAM]: [MissionV2SessionKind.TopLevel],
  [DROID_TOOL_NAMES.MessageSession]: [MissionV2SessionKind.TopLevel],
  [DROID_TOOL_NAMES.AnswerPrompt]: [MissionV2SessionKind.TopLevel],
  [DROID_TOOL_NAMES.Watch]: [MissionV2SessionKind.TopLevel],
  [DROID_TOOL_NAMES.Unwatch]: [MissionV2SessionKind.TopLevel],
} as const satisfies Record<string, readonly MissionV2SessionKind[]>;

/**
 * Sanitized names of the skills whose run in an orchestrator turns CVE
 * remediation on for its mission. The CVE remediation plugin ships both:
 * `cve-remediation` sets the workstream up and `cve-pipeline` relays its
 * daily work, so a workstream set up before the flag existed turns it on at
 * its next relay.
 */
export const CVE_REMEDIATION_SKILL_NAMES: ReadonlySet<string> = new Set([
  'cve-remediation',
  'cve-pipeline',
]);

/**
 * Starts the message id of an agent's notice that its turn failed, so the
 * orchestrator's worker knows it without reading the text.
 */
export const MISSION_AGENT_TURN_FAILED_MESSAGE_ID_PREFIX =
  'mission-agent-turn-failed:';

/**
 * How an agent's turn-failure notice starts. Agents older than the message
 * id prefix mark it only this way.
 */
export const MISSION_AGENT_TURN_FAILED_NOTICE_LEAD =
  'Automatic notice: my last turn failed before I finished, because ';

/** Why a workstream orchestrator or agent refuses a request for Spec mode. */
export const SPEC_MODE_REFUSED_MESSAGE =
  "A workstream orchestrator or agent can't enter Spec mode.";

/** The ids that are a thread's, as the refusal of a `threadId` that is none lists them. */
export const CHAT_THREAD_ID_SOURCES =
  "a message's thread= value, a threadId an earlier call returned, or the messageId of a top-level post you made";
