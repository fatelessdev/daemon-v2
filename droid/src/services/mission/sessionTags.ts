import {
  MISSION_SESSION_TAG,
  SESSION_TAG_EXEC,
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SESSION_TAG_MISSION_WORKER,
  SESSION_TAG_SUBAGENT,
} from '@factory/common/session';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  type SessionTag,
  type MissionSessionTagMetadata,
  SESSION_TAG_TASK_SUBAGENT_PROCESS,
} from '@factory/droid-sdk-core/protocol/session';

export function buildMissionSessionTag(
  metadata: MissionSessionTagMetadata
): SessionTag {
  return {
    name: MISSION_SESSION_TAG,
    metadata: {
      role: metadata.role,
      missionId: metadata.missionId,
    },
  };
}

export function upsertMissionSessionTag(
  tags: SessionTag[] | undefined,
  metadata: MissionSessionTagMetadata
): SessionTag[] {
  return [
    ...(tags ?? []).filter((tag) => tag.name !== MISSION_SESSION_TAG),
    buildMissionSessionTag(metadata),
  ];
}

export function removeMissionSessionTag(
  tags: SessionTag[] | undefined
): SessionTag[] | undefined {
  const nextTags = (tags ?? []).filter(
    (candidate) => candidate.name !== MISSION_SESSION_TAG
  );
  return nextTags.length > 0 ? nextTags : undefined;
}

export function getMissionSessionTagMetadata(
  tags: SessionTag[] | undefined
): MissionSessionTagMetadata | null {
  const tag = tags?.find((candidate) => candidate.name === MISSION_SESSION_TAG);
  if (!tag?.metadata) {
    return null;
  }

  const { role, missionId } = tag.metadata;
  if (
    role !== DecompSessionType.Orchestrator &&
    role !== DecompSessionType.Worker
  ) {
    return null;
  }
  if (typeof missionId !== 'string' || missionId.length === 0) {
    return null;
  }

  return { role, missionId };
}

export function isMissionOrchestratorSession(
  tags: SessionTag[] | undefined
): boolean {
  const metadata = getMissionSessionTagMetadata(tags);
  return metadata?.role === DecompSessionType.Orchestrator;
}

export function isMissionWorkerSession(
  tags: SessionTag[] | undefined
): boolean {
  const metadata = getMissionSessionTagMetadata(tags);
  return metadata?.role === DecompSessionType.Worker;
}

/** Whether this session's delegated host exits after its turn completes. */
export function isDelegatedTurnExitSession(
  tags: SessionTag[] | undefined
): boolean {
  return (
    isMissionWorkerSession(tags) ||
    (tags?.some((tag) => tag.name === SESSION_TAG_SUBAGENT) ?? false)
  );
}

/**
 * Bare tags of hosts that close the session once its turn ends: a Task child
 * (local or remote process) and `droid exec`. Matched by name here rather
 * than through `hasTaskSubagentSessionTag` / `hasExecSessionTag`, because
 * `@factory/utils/session` loads `@factory/logging` and `@factory/daemon-sdk`
 * at import time, and this module must stay importable without them.
 */
const CLOSED_AFTER_TURN_TAG_NAMES: ReadonlySet<string> = new Set([
  SESSION_TAG_SUBAGENT,
  SESSION_TAG_TASK_SUBAGENT_PROCESS,
  SESSION_TAG_EXEC,
]);

/**
 * Whether the host closes this session once its turn ends, which stops any
 * Script run the model released as `running`; such a run must be collected
 * before the turn ends or its result is lost. Wider than
 * `isDelegatedTurnExitSession` because `droid exec` also exits after its
 * turn: it drains owed background Task completions first, so Task delivery
 * stays persistent there, but there is no such drain for Script runs.
 */
export function isSessionClosedAfterTurn(
  tags: SessionTag[] | undefined
): boolean {
  return (
    isMissionWorkerSession(tags) ||
    (tags?.some((tag) => CLOSED_AFTER_TURN_TAG_NAMES.has(tag.name)) ?? false)
  );
}

/**
 * True when the session is a missions v1 worker under either of the two
 * parallel marker systems: the structured mission tag with a Worker role, or
 * the bare `mission-worker` tag applied by MissionRunner exec sessions (which
 * carries no metadata, so `isMissionWorkerSession` alone would miss it).
 */
function isMissionV1WorkerContext(tags: SessionTag[] | undefined): boolean {
  return (
    isMissionWorkerSession(tags) ||
    (tags ?? []).some((tag) => tag.name === SESSION_TAG_MISSION_WORKER)
  );
}

/**
 * Whether another agent, not a person, reads this session's replies: a Task
 * child or a missions v1 worker. A Missions 2.0 agent is not one: a person
 * opens and reads it like any other session, so it keeps the user's output
 * style, which callers withhold only from agent-driven sessions.
 */
export function isAgentDrivenSession(tags: SessionTag[] | undefined): boolean {
  return (
    isMissionV1WorkerContext(tags) ||
    (tags?.some(
      (tag) =>
        tag.name === SESSION_TAG_SUBAGENT ||
        tag.name === SESSION_TAG_TASK_SUBAGENT_PROCESS
    ) ??
      false)
  );
}

/**
 * Whether this session's host reads only its one turn, so work owed to the
 * session must land inside that turn: a Task child or delegated worker, whose
 * caller takes the turn's result. A `droid exec` root closes after its turn but
 * first drains owed background completions as further turns, so work owed to
 * the session can still arrive there after the turn ends. Task children and
 * missions v1 workers are launched through `droid exec` too, but their hosts
 * exit after the one turn without that drain, so their markers outrank the
 * exec tag.
 */
export function isSingleTurnHostSession(
  tags: SessionTag[] | undefined
): boolean {
  if (!isSessionClosedAfterTurn(tags)) return false;
  const isExecRoot =
    (tags?.some((tag) => tag.name === SESSION_TAG_EXEC) ?? false) &&
    !isAgentDrivenSession(tags);
  return !isExecRoot;
}

/**
 * True for a missions v1 orchestrator or worker under either marker system:
 * the structured mission tag, or the bare `mission-orchestrator` /
 * `mission-worker` tags that exec and MissionRunner sessions carry before (or
 * without) the structured tag.
 */
export function isMissionV1Session(tags: SessionTag[] | undefined): boolean {
  return (
    getMissionSessionTagMetadata(tags) !== null ||
    isMissionV1WorkerContext(tags) ||
    (tags ?? []).some((tag) => tag.name === SESSION_TAG_MISSION_ORCHESTRATOR)
  );
}

/**
 * Built-in droids that exist only to run mission validation steps (the
 * in-memory configs in `@/services/droids/BuiltInDroidConfigs`, kept in sync
 * with this list by a test there). They are gated by name rather than by a
 * frontmatter flag: droid frontmatter is a superset of the Claude Code agent
 * format that users own and copy between tools, so mission plumbing stays out
 * of it.
 */
export const MISSION_WORKER_ONLY_DROID_NAMES: ReadonlySet<string> = new Set([
  'scrutiny-feature-reviewer',
  'user-testing-flow-validator',
]);

/**
 * Whether a droid may be surfaced or spawned in a session with the given tags.
 * Mission-validation droids are exclusive to missions v1 worker sessions;
 * mission2 sessions and their subagents carry neither worker marker, so they
 * are excluded along with regular sessions.
 */
export function isDroidAvailableInSession(
  droidName: string | undefined,
  tags: SessionTag[] | undefined
): boolean {
  return (
    droidName === undefined ||
    !MISSION_WORKER_ONLY_DROID_NAMES.has(droidName) ||
    isMissionV1WorkerContext(tags)
  );
}

export function getDecompSessionTypeFromTags(
  tags: SessionTag[] | undefined
): DecompSessionType | undefined {
  const missionTagMetadata = getMissionSessionTagMetadata(tags);
  if (missionTagMetadata) {
    return missionTagMetadata.role;
  }

  return undefined;
}
