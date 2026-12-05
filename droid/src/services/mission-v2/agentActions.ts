import {
  MissionAgentArchive,
  MissionAgentAttentionKind,
  MissionV2SessionKind,
  type MissionV2SessionTagMetadata,
} from '@factory/common/session';
import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';
import { isByomProvider } from '@factory/utils/computers';

import { relayClientCapabilities } from '@/services/askUser/queuedAskUser';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  findMissionSession,
  getOpenedSessionParentId,
  readDaemonMissionV2Session,
} from '@/services/mission-v2/agents';
import {
  getBusyReason,
  isMachineOffline,
  resolveAgentMachine,
  resolveMissionRecipient,
  syncMissionAgentArchive,
} from '@/services/mission-v2/archive';
import {
  MissionAgentMachineReach,
  MissionMessageDeliveryFailureReason,
  MissionStorageMode,
} from '@/services/mission-v2/enums';
import { getMissionDelegationTarget } from '@/services/mission-v2/machines';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import type {
  ListedMissionV2Session,
  MissionAgentRosterEntry,
  MissionMessageDeliveryProgress,
} from '@/services/mission-v2/types';

import type {
  ArchiveAgentResult,
  InterruptAgentResult,
} from '@factory/droid-core/tools/definitions';
import type { DaemonOpenedSessionInfo } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * The agent an action acts on: the session id a tool call names, or the
 * roster entry a caller that already read the complete roster resolved.
 */
type AgentActionTarget = string | MissionAgentRosterEntry;

interface AgentActionOptions {
  onSideEffectCommitted?: () => void;
  /**
   * Revalidate a system action after reads, immediately before each write,
   * including when the write is about to be sent after connection waits.
   */
  beforeSideEffect?: () => void;
}

/** Runs `beforeSideEffect` again whenever the request is about to be sent. */
function dispatchAdmission(beforeSideEffect: (() => void) | undefined) {
  return beforeSideEffect
    ? {
        beforeDispatch: () => {
          beforeSideEffect();
          return true;
        },
      }
    : {};
}

/**
 * Unknown background counts count as work unless `unknownBackgroundWorkIsIdle`;
 * a closed worker runs nothing.
 */
export function isMissionAgentWorking(
  opened: readonly DaemonOpenedSessionInfo[],
  sessionId: string,
  { unknownBackgroundWorkIsIdle = false } = {}
): boolean {
  const own = opened.find((session) => session.sessionId === sessionId);
  return (
    own !== undefined &&
    (own.workingState !== DroidWorkingState.Idle ||
      (own.backgroundWorkCount === undefined
        ? !unknownBackgroundWorkIsIdle
        : own.backgroundWorkCount !== 0) ||
      opened.some(
        (session) =>
          getOpenedSessionParentId(session) === sessionId &&
          session.workingState !== DroidWorkingState.Idle
      ))
  );
}

/**
 * Archives only the agent's server record, for an agent no daemon runs:
 * `why` says why its machine was left alone. A record the server already
 * has archived is left as it is.
 */
async function archiveAgentRecord({
  identity,
  sessionId,
  label,
  archived,
  why,
  message,
  lastReport,
  onSideEffectCommitted,
  beforeSideEffect,
}: Pick<AgentActionOptions, 'onSideEffectCommitted' | 'beforeSideEffect'> & {
  identity: MissionV2SessionTagMetadata;
  sessionId: string;
  label: string;
  archived: boolean;
  why: string;
  message: string;
  /**
   * The agent as its machine last reported it to the server, for a machine
   * that may still hold its work: pausing a computer neither ends a turn nor
   * answers a prompt, and a machine off the relay can still run one.
   */
  lastReport?: MissionAgentRosterEntry;
}): Promise<ArchiveAgentResult> {
  if (archived) {
    return { sessionId, message: `Agent ${label} is already archived.` };
  }
  const busyReason = lastReport && getBusyReason(lastReport);
  if (busyReason) {
    throw new MetaError(
      `Can't archive agent ${label}: ${why}, but as it last reported, ${busyReason}. Archive only an agent that is idle with nothing pending.`,
      { missionId: identity.missionId, reason: 'agent_busy' }
    );
  }
  beforeSideEffect?.();
  const sync = await syncMissionAgentArchive(identity, sessionId, {
    archived: true,
  });
  if (!sync.synced) {
    throw new MetaError(
      `Can't archive agent ${label}: ${why}, and the server refused the archive: ${sync.reason}`,
      { missionId: identity.missionId, reason: 'agent_archive_not_synced' }
    );
  }
  onSideEffectCommitted?.();
  return { sessionId, message };
}

/** A refused archive whose agent waits only on a queued question set. */
export function isMissionAgentAwaitingAnswerError(error: unknown): boolean {
  return (
    error instanceof MetaError &&
    error.metadata?.reason === 'agent_busy' &&
    error.metadata?.state === MissionAgentAttentionKind.AskUser
  );
}

/**
 * Archives an idle mission agent on its own daemon, then archives its server
 * record. Pending prompts and live work refuse the archive. Background work
 * is checked when the daemon reports it: a machine on an older Droid doesn't,
 * so its open worker is archived with a warning in the message, unless
 * `refuseUnknownBackgroundWork` refuses it instead.
 *
 * When no daemon can be asked, only the server record is archived: for a
 * computer that is gone, one that is stopped, or a BYOM machine that is
 * offline. The stopped and offline cases refuse an agent whose last report
 * still showed work.
 *
 * `beforeSideEffect` runs before each write and may throw to cancel. Once the
 * daemon's archive commits, `onSideEffectCommitted` runs; a cancellation at
 * the next check then keeps that archive and skips the server's.
 */
export async function archiveAndSyncMissionAgent(
  identity: MissionV2SessionTagMetadata,
  target: AgentActionTarget,
  {
    onSideEffectCommitted,
    beforeSideEffect,
    refuseUnknownBackgroundWork = false,
  }: AgentActionOptions & { refuseUnknownBackgroundWork?: boolean } = {}
): Promise<ArchiveAgentResult> {
  const agent =
    typeof target === 'string'
      ? (await findMissionSession(identity, target, { includeGone: true }))
          .agent
      : target;
  if (!agent || agent.sessionId === identity.missionId) {
    throw new MetaError(
      'ArchiveAgent archives agents; the orchestrator cannot archive itself.',
      { missionId: identity.missionId }
    );
  }
  const label = agent.title
    ? `${agent.sessionId} ("${agent.title}")`
    : agent.sessionId;
  // MessageSession can't reach an archived session, so a top-level session
  // has no way to bring its agent back.
  const topLevel = identity.kind === MissionV2SessionKind.TopLevel;
  const leftOut = topLevel
    ? 'ListSessions leaves it out.'
    : 'ListAgents leaves it out.';
  const restore = topLevel
    ? 'Only the user can restore it.'
    : 'SendMessage to it restores it.';
  const leftOutAndRestore = topLevel
    ? `${leftOut} ${restore}`
    : 'ListAgents leaves it out, and SendMessage to it restores it.';
  const alreadyArchived: ArchiveAgentResult = {
    sessionId: agent.sessionId,
    message: `Agent ${label} is already archived.`,
  };
  // Only a daemon's listing is the agent's own machine. A server's archive can
  // come from another client while the agent still works on its machine, so
  // that machine is read below unless its computer is gone.
  if (
    agent.archived === MissionAgentArchive.ComputerDeleted ||
    (agent.archived &&
      getMissionStorageMode(identity) ===
        MissionStorageMode.SyncOffSingleMachine)
  ) {
    return alreadyArchived;
  }
  const record = {
    identity,
    sessionId: agent.sessionId,
    label,
    archived: agent.archived !== undefined,
    onSideEffectCommitted,
    beforeSideEffect,
  };
  const machine = await resolveAgentMachine(agent.computerId);
  if (machine.reach === MissionAgentMachineReach.Gone) {
    return archiveAgentRecord({
      ...record,
      why: 'its computer no longer exists',
      message: `Archived agent ${label}, whose computer no longer exists. ${leftOut}`,
    });
  }
  // The agent's last report stands in for its live state, so a stopped
  // computer isn't woken just to read it.
  if (machine.reach === MissionAgentMachineReach.Stopped) {
    return archiveAgentRecord({
      ...record,
      why: "its computer isn't running",
      message: `Archived agent ${label}, whose computer isn't running, so nothing runs there and it wasn't woken. ${leftOutAndRestore}`,
      lastReport: agent,
    });
  }
  // The idle check needs the agent's live state, so its machine is reached
  // even when that wakes a computer its provider last reported running. A
  // BYOM machine whose daemon isn't connected to the relay can't be woken, so
  // the agent's last report stands in; any other machine that can't be
  // reached fails the call with the connection's reason.
  const { computer } = machine;
  const core = new DelegationCore(computer);
  let listed: ListedMissionV2Session | undefined;
  try {
    listed = await readDaemonMissionV2Session(core, agent.sessionId);
  } catch (error) {
    if (
      !computer ||
      !isByomProvider(computer.providerType) ||
      !isMachineOffline(error)
    ) {
      throw error;
    }
    return archiveAgentRecord({
      ...record,
      why: 'its machine is offline',
      message: `Archived agent ${label}, whose machine is offline and last reported it idle. ${leftOutAndRestore}`,
      lastReport: agent,
    });
  }
  if (!listed) {
    if (agent.archived) return alreadyArchived;
    throw new MetaError(
      `Can't archive agent ${label}: its machine no longer has the session.`,
      { missionId: identity.missionId, reason: 'agent_session_missing' }
    );
  }
  if (listed.archivedAt !== null) {
    beforeSideEffect?.();
    const sync = await syncMissionAgentArchive(identity, agent.sessionId, {
      archived: true,
    });
    return sync.synced
      ? alreadyArchived
      : {
          sessionId: agent.sessionId,
          message: `Agent ${label} is already archived on its machine, but the server refused the archive (${sync.reason}), so the workstream's list may still show it.`,
        };
  }
  // The listing is from when the agent last went idle, so it can still hold
  // work that ended since, such as a background command that exited without
  // a completion wake, and miss a message admitted since. Loading the open
  // session reads both afresh. A daemon that predates prompt counts reads an
  // unopened session's prompts only once it is loaded.
  const wasOpen = listed.open;
  const loaded =
    wasOpen || listed.entry.waitingOn === 'unknown'
      ? await core.loadSession({
          sessionId: agent.sessionId,
          messageLimit: 1,
          // The daemon counts this connection among the clients of the
          // agent's session.
          clientCapabilities: relayClientCapabilities(identity.missionId),
        })
      : undefined;
  if (!wasOpen && loaded) {
    listed =
      (await readDaemonMissionV2Session(core, agent.sessionId)) ?? listed;
  }
  // A session with no worker before the load had nothing in the background.
  const backgroundWorkCount = wasOpen ? loaded?.backgroundWork : 0;
  const busyReason =
    getBusyReason(listed.entry, {
      backgroundWork: backgroundWorkCount,
      queuedMessages: loaded?.queuedMessages,
    }) ??
    (backgroundWorkCount === undefined && refuseUnknownBackgroundWork
      ? "its machine runs an older Droid that doesn't report background commands and Scripts, so they couldn't be checked"
      : undefined);
  if (busyReason) {
    throw new MetaError(
      `Can't archive agent ${label}: ${busyReason}. Archive only an agent that is idle with nothing pending.`,
      {
        missionId: identity.missionId,
        reason: 'agent_busy',
        state: listed.entry.waitingOn ?? undefined,
      }
    );
  }
  // The daemon refuses a session that started working since the check.
  await core.withController((controller) =>
    controller.archiveSession(agent.sessionId, {
      force: false,
      ...dispatchAdmission(beforeSideEffect),
    })
  );
  onSideEffectCommitted?.();
  beforeSideEffect?.();
  const sync = await syncMissionAgentArchive(identity, agent.sessionId, {
    archived: true,
  });
  const archived = sync.synced
    ? `Archived agent ${label}. ${leftOutAndRestore}`
    : `Archived agent ${label} on its machine, but the server refused the archive (${sync.reason}), so the workstream's list may still show it. ${restore}`;
  return {
    sessionId: agent.sessionId,
    message:
      backgroundWorkCount === undefined
        ? `${archived} Its machine runs an older Droid that doesn't report background commands and Scripts, so those couldn't be checked.`
        : archived,
  };
}

/**
 * Dismisses the agent's queued AskUser sets, which outlive an interrupt, so
 * a removal that stops the agent can archive it and no later answer starts a
 * turn on the removed machine. A dismissal is recorded without waking the
 * agent. Returns how many sets it dismissed.
 */
export async function dismissQueuedMissionAgentQuestions(
  identity: MissionV2SessionTagMetadata,
  agent: MissionAgentRosterEntry,
  { beforeSideEffect }: Pick<AgentActionOptions, 'beforeSideEffect'> = {}
): Promise<number> {
  const machine = await resolveAgentMachine(agent.computerId);
  if (machine.reach !== MissionAgentMachineReach.Reachable) return 0;
  return await new DelegationCore(machine.computer).withController(
    async (controller) => {
      const loaded = await controller.loadSession({
        sessionId: agent.sessionId,
        messageLimit: 1,
        // As the archive's load: a removal the user withdraws leaves the
        // agent running.
        clientCapabilities: relayClientCapabilities(identity.missionId),
      });
      const queued = (loaded.pendingAskUserRequests ?? []).filter(
        (request) => request.blocking === false
      );
      for (const request of queued) {
        beforeSideEffect?.();
        await controller.respondToAskUser({
          requestId: request.requestId,
          sessionId: agent.sessionId,
          result: { cancelled: true, answers: [] },
        });
      }
      return queued.length;
    }
  );
}

/** Interrupts live agent work without waiting for its turn to settle. */
export async function interruptMissionAgent(
  identity: MissionV2SessionTagMetadata,
  target: AgentActionTarget,
  {
    onSideEffectCommitted,
    beforeSideEffect,
    delivery,
    unknownBackgroundWorkIsIdle = false,
  }: AgentActionOptions & {
    delivery?: MissionMessageDeliveryProgress;
    /** Take an older Droid's missing background work count as none. */
    unknownBackgroundWorkIsIdle?: boolean;
  } = {}
): Promise<InterruptAgentResult> {
  const recipient =
    typeof target === 'string'
      ? await resolveMissionRecipient(identity, target)
      : target;
  const { sessionId, computerId } = recipient;
  delivery?.setRecipient(recipient);
  if (sessionId === identity.missionId) {
    throw new MetaError(
      identity.kind === MissionV2SessionKind.TopLevel
        ? 'InterruptAgent targets your agents; you cannot interrupt yourself.'
        : 'InterruptAgent targets agents; the orchestrator cannot interrupt itself.',
      { reason: MissionMessageDeliveryFailureReason.InvalidRecipient }
    );
  }
  const core = new DelegationCore(await getMissionDelegationTarget(computerId));
  const alreadyIdle = {
    sessionId,
    message: `Agent ${sessionId} is already idle; there was nothing to interrupt.`,
  };
  // A closed session runs nothing. Archived agents can still have a worker,
  // as after a forced archive.
  const opened = await core.withController((controller) =>
    controller.listOpenedSessions({ includeArchived: true })
  );
  if (
    !isMissionAgentWorking(opened, sessionId, { unknownBackgroundWorkIsIdle })
  ) {
    return alreadyIdle;
  }
  await core.withController((controller) =>
    controller.interruptSession(sessionId, dispatchAdmission(beforeSideEffect))
  );
  onSideEffectCommitted?.();
  return { sessionId };
}
