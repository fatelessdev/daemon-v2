import { createHash } from 'node:crypto';

import {
  MissionAgentArchive,
  MissionV2SessionKind,
} from '@factory/common/session';
import { DaemonClient } from '@factory/daemon-sdk';
import {
  isMissionV2Lead,
  MissionMachineTargetKind,
} from '@factory/droid-sdk-core/protocol/session';
import {
  formatMention,
  type MentionableMember,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getMissionMachineRemovalStandings,
  MissionMachineRemovalStanding,
  missionMachineTargetKey,
} from '@factory/utils/mission';
import { promisePool } from '@factory/utils/promise';

import {
  MACHINE_REMOVAL_WAKE_ID_PREFIX,
  MACHINES_ADDED_BACK_NOTICE_ID_PREFIX,
} from '@/constants/constants';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  archiveAndSyncMissionAgent,
  dismissQueuedMissionAgentQuestions,
  interruptMissionAgent,
  isMissionAgentAwaitingAnswerError,
} from '@/services/mission-v2/agentActions';
import {
  listMissionAgentTargets,
  readDaemonMissionV2Session,
} from '@/services/mission-v2/agents';
import {
  isGoneMissionAgentComputerError,
  isMachineOffline,
  resolveAgentMachine,
} from '@/services/mission-v2/archive';
import {
  MissionAgentMachineReach,
  MissionRemovalAction,
  MissionRemovalInterrupt,
} from '@/services/mission-v2/enums';
import {
  getEnforceableMissionMachineRemovals,
  getGoverningMissionMachineRemoval,
  isMissionMachineRemovalImmediate,
} from '@/services/mission-v2/machines';
import {
  deliverMissionMessage,
  getMissionMessageSender,
} from '@/services/mission-v2/messages';
import { isListedMissionAgentActive } from '@/services/mission-v2/roster';
import type {
  MissionAgentRosterEntry,
  MissionMachinesAddedBackNotice,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';

const RECONCILE_INTERVAL_MS = 30_000;
/** An interrupted agent usually settles within seconds; archive it then. */
const AFTER_INTERRUPT_RETRY_MS = 3_000;
/** Removal records stay in the tag for good; recheck a settled set rarely. */
const SETTLED_RECHECK_MS = 5 * 60_000;
/** Session registration can land after the edit's first empty roster read. */
const REGISTRATION_GRACE_MS = 2 * 60_000;
const REMOVAL_ACTION_CONCURRENCY = 4;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type MissionMachineRemovals = ReturnType<
  typeof getEnforceableMissionMachineRemovals
>;

function removalsKey(removals: MissionMachineRemovals): string {
  return JSON.stringify(
    removals.map((removal) => [
      removal.label,
      removal.mode,
      removal.removedAt,
      removal.deadline ?? null,
      missionMachineTargetKey(removal.target),
    ])
  );
}

/**
 * A pointer-only backend record keeps an agent's template but not the label
 * that tells two sizes of one environment apart, so while a removal of that
 * template is in force the label is read from the agent's hosting daemon. A
 * stopped or deleted computer isn't read. While another size of the template
 * is still listed, an agent on a stopped computer can't be placed: it comes
 * back as `stoppedOn`, to be read once its computer runs. Otherwise its
 * agent stays as recorded, and its target's removal governs it.
 */
async function withHostedMachineLabel(
  agent: MissionAgentRosterEntry,
  removals: MissionMachineRemovals,
  listedTemplateIds: ReadonlySet<string>
): Promise<{ agent: MissionAgentRosterEntry } | { stoppedOn: string | null }> {
  const { templateId } = agent;
  if (
    !templateId ||
    agent.machineLabel !== undefined ||
    !removals.some(
      ({ target }) =>
        target.kind === MissionMachineTargetKind.Template &&
        target.templateId === templateId
    )
  ) {
    return { agent };
  }
  const machine = await resolveAgentMachine(agent.computerId);
  if (
    machine.reach === MissionAgentMachineReach.Stopped &&
    listedTemplateIds.has(templateId)
  ) {
    return { stoppedOn: agent.computerId };
  }
  if (machine.reach !== MissionAgentMachineReach.Reachable) return { agent };
  const listed = await readDaemonMissionV2Session(
    new DelegationCore(machine.computer),
    agent.sessionId
  );
  const machineLabel =
    listed?.entry.templateId === templateId
      ? listed.entry.machineLabel
      : undefined;
  return {
    agent: machineLabel === undefined ? agent : { ...agent, machineLabel },
  };
}

function removalRecordKey(removal: { label: string; removedAt: number }) {
  return `${removal.label}\0${removal.removedAt}`;
}

/** Whether one machine edit records a removal `before` didn't have. */
export function isMachineRemovalEdit({
  before,
  after,
}: {
  before: MissionV2SessionTagMetadata;
  after: MissionV2SessionTagMetadata;
}): boolean {
  if (after.kind !== MissionV2SessionKind.Orchestrator) return false;
  const known = new Set(
    (before.kind === MissionV2SessionKind.Orchestrator
      ? (before.removedMachines ?? [])
      : []
    ).map(removalRecordKey)
  );
  return (after.removedMachines ?? []).some(
    (removal) => !known.has(removalRecordKey(removal))
  );
}

/**
 * The notice owed when one machine edit adds machines back over their
 * removals: each removal record `before` had that `after` dropped, whose
 * target `after` lists. Taking a label back drops the removal, which can
 * leave the machines exactly as the orchestrator last saw them, so no
 * machines notice would tell it the removal is cancelled. Planned per edit,
 * since a remove and an add-back between two notices cancel out in the
 * state they leave.
 */
export function planMissionMachinesAddedBackNotice({
  before,
  after,
}: {
  before: MissionV2SessionTagMetadata;
  after: MissionV2SessionTagMetadata;
}): MissionMachinesAddedBackNotice | undefined {
  if (
    before.kind !== MissionV2SessionKind.Orchestrator ||
    after.kind !== MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  const kept = new Set((after.removedMachines ?? []).map(removalRecordKey));
  const dropped = (before.removedMachines ?? []).filter(
    (removal) => !kept.has(removalRecordKey(removal))
  );
  const labels = [
    ...new Set(
      getMissionMachineRemovalStandings({
        machines: after.machines,
        removedMachines: dropped,
      }).flatMap((status) =>
        status.standing === MissionMachineRemovalStanding.Relisted
          ? [status.listedAs]
          : []
      )
    ),
  ].sort();
  if (labels.length === 0) return undefined;
  const names = labels.map((label) => `\`${label}\``).join(', ');
  return {
    sessionId: after.missionId,
    messageId: `${MACHINES_ADDED_BACK_NOTICE_ID_PREFIX}${createHash('sha256')
      .update(
        [after.missionId, ...dropped.map(removalRecordKey).sort()].join('\n')
      )
      .digest('hex')
      .slice(0, 16)}`,
    // Labels are user text; a literal reminder tag in one would make
    // compaction read the notice as something other than one reminder.
    text: wrapInSystemReminder(
      escapeUserMessageSystemTags(
        `The user added ${names} back to this workstream's machines, so ${labels.length === 1 ? 'its removal is' : 'their removals are'} cancelled: agents there that are still running keep running, and SendMessage reaches them or restores ones the removal archived.`
      )
    ),
  };
}

type ReadMissionRemovalSession = () => {
  sessionId: string | null;
  identity: MissionV2SessionTagMetadata | undefined;
};

/**
 * The orchestrator host owns removal work, independently of model turns.
 * Triggers coalesce, and a trigger during IO requests just one follow-up.
 */
export class MissionMachineRemovalEnforcer {
  private running: Promise<void> | undefined;

  private rerun = false;

  private generation = 0;

  private disposed = false;

  private sessionId: string | undefined;

  private pollTimer: ReturnType<typeof setTimeout> | undefined;

  /** Apart from {@link pollTimer}, which means a pass is pending. */
  private stoppedProbeTimer: ReturnType<typeof setTimeout> | undefined;

  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  /** The removals of the last pass that left no governed agent unarchived. */
  private settled: { key: string; at: number } | undefined;

  /** The removal set whose discovery is running or whose retry is scheduled. */
  private lastPassKey: string | undefined;

  /** The scheduled look at stopped computers, which a pass replaces. */
  private stoppedProbe: object | undefined;

  /** The removals derived from the last identity read, which tag writes replace. */
  private derived:
    | {
        identity: MissionV2SessionTagMetadata;
        removals: MissionMachineRemovals;
        key: string;
      }
    | undefined;

  /**
   * Archived agents found idle once their removal was immediate, by agent
   * and removal. A forced archive can leave an agent working, so each is
   * checked on its daemon once.
   */
  private readonly confirmedIdle = new Set<string>();

  /**
   * Archived agents interrupted once under a removal, keyed as
   * `confirmedIdle`. An older Droid reports no background work count, which
   * reads as work; after one interrupt cancelled what ran, its idle report is
   * taken as final.
   */
  private readonly interruptedArchived = new Set<string>();

  /**
   * Agent actions that failed in a way a retry would repeat, by agent and
   * action, with the removal set they failed under. A changed set or a reset
   * tries them again; the agent's other action still runs.
   */
  private readonly suspended = new Map<string, string>();

  /**
   * Notices that an edit added machines back over their removals, by message
   * id, held for the orchestrator's next request to persist; an edit starts
   * no turn of its own.
   */
  private readonly addedBackNotices = new Map<
    string,
    MissionMachinesAddedBackNotice
  >();

  private readonly readSession: ReadMissionRemovalSession;

  constructor(readSession: ReadMissionRemovalSession) {
    this.readSession = readSession;
  }

  /**
   * Holds the notice one machine edit owes, if it added a machine back
   * ({@link planMissionMachinesAddedBackNotice}).
   */
  noteMachinesAddedBack(edit: {
    before: MissionV2SessionTagMetadata;
    after: MissionV2SessionTagMetadata;
  }): void {
    const notice = planMissionMachinesAddedBackNotice(edit);
    if (notice) this.addedBackNotices.set(notice.messageId, notice);
  }

  /** The held added-back notices for `sessionId`, oldest first. */
  getAddedBackNotices(
    sessionId: string
  ): readonly MissionMachinesAddedBackNotice[] {
    return [...this.addedBackNotices.values()].filter(
      (notice) => notice.sessionId === sessionId
    );
  }

  /** Drops a held notice once its session's transcript has it. */
  acknowledgeAddedBackNotice(messageId: string): void {
    this.addedBackNotices.delete(messageId);
  }

  /** Best effort: callers never await network work on the agent request path. */
  reconcile(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.rerun = true;
    if (!this.running) {
      const running = this.drain().finally(() => {
        if (this.running === running) {
          this.running = undefined;
          if (this.rerun && !this.disposed) void this.reconcile();
        }
      });
      this.running = running;
    }
    return this.running;
  }

  /**
   * Starts a pass in the background when one is due. Request boundaries leave
   * pending work to its timers and recheck settled removals rarely. Explicit
   * edit/load/timer triggers still reconcile now.
   */
  scheduleReconcileIfDue(): void {
    if (this.disposed) return;
    const identity = this.readIdentity();
    if (!identity) return;
    const { removals, key } = this.removalsOf(identity);
    if (removals.length === 0) return;
    if (
      this.sessionId === identity.missionId &&
      ((this.lastPassKey === key &&
        (this.running !== undefined || this.pollTimer !== undefined)) ||
        (this.settled?.key === key &&
          Date.now() - this.settled.at < SETTLED_RECHECK_MS))
    ) {
      return;
    }
    void this.reconcile();
  }

  /** Invalidate pending effects and timers before changing the host's session. */
  reset(): void {
    this.generation++;
    this.rerun = false;
    this.sessionId = undefined;
    this.settled = undefined;
    this.lastPassKey = undefined;
    this.confirmedIdle.clear();
    this.interruptedArchived.clear();
    this.suspended.clear();
    this.addedBackNotices.clear();
    this.clearTimers();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  private clearTimers(): void {
    clearTimeout(this.pollTimer);
    clearTimeout(this.stoppedProbeTimer);
    clearTimeout(this.deadlineTimer);
    this.pollTimer = undefined;
    this.stoppedProbeTimer = undefined;
    this.deadlineTimer = undefined;
    this.stoppedProbe = undefined;
  }

  private readIdentity(): MissionV2SessionTagMetadata | undefined {
    const { sessionId, identity } = this.readSession();
    return isMissionV2Lead(identity) && identity.missionId === sessionId
      ? identity
      : undefined;
  }

  private removalsOf(identity: MissionV2SessionTagMetadata): {
    removals: MissionMachineRemovals;
    key: string;
  } {
    if (this.derived?.identity !== identity) {
      const removals = getEnforceableMissionMachineRemovals(identity);
      this.derived = { identity, removals, key: removalsKey(removals) };
    }
    return this.derived;
  }

  private async drain(): Promise<void> {
    while (this.rerun && !this.disposed) {
      this.rerun = false;
      let currentSessionId = this.sessionId;
      let generation = this.generation;
      try {
        currentSessionId = this.readSession().sessionId ?? undefined;
        if (this.sessionId !== currentSessionId) {
          this.reset();
          this.sessionId = currentSessionId;
        }
        generation = this.generation;
        await this.reconcileOnce(generation);
      } catch (error) {
        // Action errors can contain user titles; never log their messages.
        logWarn(
          '[MissionV2] Machine removal reconcile failed; retrying later',
          {
            sessionId: currentSessionId,
            reason: 'reconcile_failed',
            errorName: error instanceof Error ? error.name : 'UnknownError',
          }
        );
        if (this.isCurrent(generation)) this.schedulePoll();
      }
    }
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && this.generation === generation;
  }

  private schedulePoll(delay = RECONCILE_INTERVAL_MS): void {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      void this.reconcile();
    }, delay);
    this.pollTimer.unref?.();
  }

  /**
   * Looks at stopped computers rarely, without starting them, and reconciles
   * once one runs: a turn a forced archive left running there resumes when it
   * starts, and an idle orchestrator sends no request boundary to recheck
   * from.
   */
  private scheduleStoppedProbe(computerIds: readonly (string | null)[]): void {
    const probe = {};
    clearTimeout(this.stoppedProbeTimer);
    this.stoppedProbe = probe;
    this.stoppedProbeTimer = setTimeout(() => {
      void this.probeStoppedComputers(probe, computerIds);
    }, SETTLED_RECHECK_MS);
    this.stoppedProbeTimer.unref?.();
  }

  /** Reconciles on the first computer that runs, without waiting for the rest. */
  private async probeStoppedComputers(
    probe: object,
    computerIds: readonly (string | null)[]
  ): Promise<void> {
    const isCurrent = () => !this.disposed && this.stoppedProbe === probe;
    let started = false;
    const start = () => {
      if (started || !isCurrent()) return;
      started = true;
      void this.reconcile();
    };
    await Promise.all(
      computerIds.map(async (computerId) => {
        try {
          const { reach } = await resolveAgentMachine(computerId);
          if (reach !== MissionAgentMachineReach.Stopped) start();
        } catch (error) {
          // A computer that can't be read is left to a pass to decide.
          if (!isCurrent()) return;
          logWarn(
            '[MissionV2] Could not read a stopped computer; reconciling',
            {
              sessionId: this.sessionId,
              reason: 'stopped_computer_probe_failed',
              errorName: error instanceof Error ? error.name : 'UnknownError',
            }
          );
          start();
        }
      })
    );
    if (!started && isCurrent()) this.scheduleStoppedProbe(computerIds);
  }

  private scheduleDeadline(deadlines: readonly (number | undefined)[]): void {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    const now = Date.now();
    const future = deadlines.filter(
      (deadline): deadline is number =>
        deadline !== undefined && Number.isFinite(deadline) && deadline > now
    );
    if (future.length === 0) return;
    this.deadlineTimer = setTimeout(
      () => {
        void this.reconcile();
      },
      Math.min(Math.min(...future) - now, MAX_TIMER_DELAY_MS)
    );
    this.deadlineTimer.unref?.();
  }

  /** Re-read immediately before the action's write, not before its remote reads. */
  private requireRemoval(
    generation: number,
    agent: MissionAgentRosterEntry,
    interrupt: boolean
  ): void {
    const identity = this.isCurrent(generation)
      ? this.readIdentity()
      : undefined;
    const removal =
      identity && identity.missionId === this.sessionId
        ? getGoverningMissionMachineRemoval(identity, agent)
        : undefined;
    if (!removal || (interrupt && !isMissionMachineRemovalImmediate(removal))) {
      throw new MetaError('Mission machine removal no longer applies', {
        reason: 'mission_machine_removal_cancelled',
      });
    }
  }

  /**
   * Interrupts the agent's work for an immediate removal. A machine that
   * can't be read without waking it, a stopped computer or a daemon off the
   * relay, is left to the archive, which can still decide from the agent's
   * last report.
   */
  private async interruptForRemoval(
    generation: number,
    identity: MissionV2SessionTagMetadata,
    agent: MissionAgentRosterEntry,
    pass: { interrupted: boolean },
    { unknownBackgroundWorkIsIdle = false } = {}
  ): Promise<MissionRemovalInterrupt> {
    const machine = await resolveAgentMachine(agent.computerId);
    if (machine.reach === MissionAgentMachineReach.Gone) {
      return MissionRemovalInterrupt.Gone;
    }
    if (machine.reach === MissionAgentMachineReach.Stopped) {
      return MissionRemovalInterrupt.Stopped;
    }
    let interrupted = false;
    try {
      await interruptMissionAgent(identity, agent, {
        unknownBackgroundWorkIsIdle,
        beforeSideEffect: () => this.requireRemoval(generation, agent, true),
        onSideEffectCommitted: () => {
          interrupted = true;
          pass.interrupted = true;
        },
      });
    } catch (error) {
      if (isGoneMissionAgentComputerError(error)) {
        return MissionRemovalInterrupt.Gone;
      }
      if (isMachineOffline(error)) {
        return MissionRemovalInterrupt.Unreachable;
      }
      throw error;
    }
    return interrupted
      ? MissionRemovalInterrupt.Interrupted
      : MissionRemovalInterrupt.Idle;
  }

  /**
   * An archived agent needs no archive, but a forced archive can leave it
   * working, so an immediate removal still stops it on its daemon. Returns
   * whether it may still be running: until its daemon reports it idle or its
   * computer is stopped or gone, since a listed archived agent always reads
   * as idle. Its queued questions need no dismissal: the archive ended their
   * inbox items, and its daemon unloads its idle worker and refuses to load
   * it again.
   */
  private async stopArchivedAgent(
    generation: number,
    identity: MissionV2SessionTagMetadata,
    agent: MissionAgentRosterEntry,
    removal: MissionMachineRemovals[number],
    pass: { interrupted: boolean; stoppedComputerIds: Set<string | null> }
  ): Promise<boolean> {
    const idleKey = `${agent.sessionId}\0${removalsKey([removal])}`;
    if (this.confirmedIdle.has(idleKey)) return false;
    const outcome = await this.interruptForRemoval(
      generation,
      identity,
      agent,
      pass,
      { unknownBackgroundWorkIsIdle: this.interruptedArchived.has(idleKey) }
    );
    if (outcome === MissionRemovalInterrupt.Interrupted) {
      this.interruptedArchived.add(idleKey);
      return true;
    }
    if (outcome === MissionRemovalInterrupt.Unreachable) return true;
    // Nothing runs on a stopped computer, but a turn a forced archive left
    // running resumes once it starts, so the computer is probed until then.
    if (outcome === MissionRemovalInterrupt.Stopped) {
      pass.stoppedComputerIds.add(agent.computerId);
      return false;
    }
    this.confirmedIdle.add(idleKey);
    return false;
  }

  private async archiveForRemoval(
    generation: number,
    identity: MissionV2SessionTagMetadata,
    agent: MissionAgentRosterEntry,
    immediate: boolean,
    pass: { interrupted: boolean }
  ): Promise<void> {
    this.requireRemoval(generation, agent, false);
    try {
      await archiveAndSyncMissionAgent(identity, agent, {
        beforeSideEffect: () => this.requireRemoval(generation, agent, false),
        // Wind-down work may go on until the deadline, and an older daemon
        // can't say whether a background command still runs.
        refuseUnknownBackgroundWork: !immediate,
      });
    } catch (error) {
      if (!immediate || !isMissionAgentAwaitingAnswerError(error)) throw error;
      // Queued questions outlive the interrupt, and an answer would start a
      // turn on the removed machine. The archive follows on the next pass,
      // once the dismissals are recorded.
      const dismissed = await dismissQueuedMissionAgentQuestions(
        identity,
        agent,
        {
          beforeSideEffect: () => this.requireRemoval(generation, agent, true),
        }
      );
      if (dismissed > 0) pass.interrupted = true;
      throw error;
    }
  }

  private async reconcileOnce(generation: number): Promise<void> {
    this.clearTimers();
    this.settled = undefined;
    this.lastPassKey = undefined;
    const identity = this.readIdentity();
    if (!identity) return;
    const { removals, key } = this.removalsOf(identity);
    if (removals.length === 0) return;
    this.lastPassKey = key;
    const pass = {
      interrupted: false,
      stoppedComputerIds: new Set<string | null>(),
    };
    // Keep the absolute deadline even if discovery is slow or fails.
    this.scheduleDeadline(removals.map((removal) => removal.deadline));
    const roster = await listMissionAgentTargets(identity, {
      requireCompleteRoster: true,
    });
    // An agent whose machine can't be told is left alone this pass rather
    // than governed as if it were on whichever size of its environment.
    let unplaced = 0;
    const listedTemplateIds = new Set(
      (isMissionV2Lead(identity) ? (identity.machines ?? []) : []).flatMap(
        ({ target }) =>
          target.kind === MissionMachineTargetKind.Template
            ? [target.templateId]
            : []
      )
    );
    const agents = (
      await promisePool(
        roster.map((agent) => async () => {
          try {
            const placed = await withHostedMachineLabel(
              agent,
              removals,
              listedTemplateIds
            );
            if ('agent' in placed) return placed.agent;
            // Nothing runs on a stopped computer, so polling its agent would
            // only repeat this; the computer is probed until it starts.
            pass.stoppedComputerIds.add(placed.stoppedOn);
            return undefined;
          } catch (error) {
            unplaced++;
            logWarn(
              "[MissionV2] Could not read an agent's machine for a removal; retrying later",
              {
                sessionId: agent.sessionId,
                reason: 'agent_machine_unread',
                errorName: error instanceof Error ? error.name : 'UnknownError',
              }
            );
            return undefined;
          }
        }),
        REMOVAL_ACTION_CONCURRENCY
      )
    ).results.filter(
      (agent): agent is MissionAgentRosterEntry => agent !== undefined
    );
    /** Archived agents whose work may still run under an immediate removal. */
    const running = new Set<string>();
    /**
     * Deadlines of wind-downs whose agents need only an interrupt once due:
     * archived ones, and ones whose archive is suspended.
     */
    const interruptDeadlines: (number | undefined)[] = [];
    const isSuspended = (
      agent: MissionAgentRosterEntry,
      action: MissionRemovalAction
    ) => this.suspended.get(`${agent.sessionId}\0${action}`) === key;
    // One unreachable machine must not hold up agents on other machines.
    await promisePool(
      agents.map((agent) => async () => {
        if (!this.isCurrent(generation)) return;
        const live = this.readIdentity();
        if (!live || live.missionId !== identity.missionId) return;
        const removal = getGoverningMissionMachineRemoval(live, agent);
        if (
          !removal ||
          agent.archived === MissionAgentArchive.ComputerDeleted
        ) {
          return;
        }
        const immediate = isMissionMachineRemovalImmediate(removal);
        let action = MissionRemovalAction.Interrupt;
        try {
          if (agent.archived) {
            if (!immediate) {
              interruptDeadlines.push(removal.deadline);
              return;
            }
            if (isSuspended(agent, action)) return;
            running.add(agent.sessionId);
            if (
              !(await this.stopArchivedAgent(
                generation,
                live,
                agent,
                removal,
                pass
              ))
            ) {
              running.delete(agent.sessionId);
            }
            return;
          }
          const archiveSuspended = isSuspended(
            agent,
            MissionRemovalAction.Archive
          );
          if (
            !immediate &&
            (archiveSuspended || isListedMissionAgentActive(agent))
          ) {
            return;
          }
          if (immediate && !isSuspended(agent, action)) {
            await this.interruptForRemoval(generation, live, agent, pass);
          }
          if (archiveSuspended) return;
          action = MissionRemovalAction.Archive;
          await this.archiveForRemoval(
            generation,
            live,
            agent,
            immediate,
            pass
          );
        } catch (error) {
          const reason =
            error instanceof MetaError &&
            (error.metadata?.reason === 'agent_busy' ||
              error.metadata?.reason === 'mission_machine_removal_cancelled')
              ? error.metadata.reason
              : undefined;
          if (reason) {
            logInfo('[MissionV2] Machine removal action deferred', {
              sessionId: agent.sessionId,
              reason,
            });
          } else if (DaemonClient.isUnsupportedMethodFailure(error)) {
            // Resending the same request to the same daemon fails the same way.
            this.suspended.set(`${agent.sessionId}\0${action}`, key);
            running.delete(agent.sessionId);
            logWarn(
              '[MissionV2] Machine removal action unsupported; suspended until the removals change',
              {
                sessionId: agent.sessionId,
                reason: 'agent_action_unsupported',
                errorName: error instanceof Error ? error.name : 'UnknownError',
              }
            );
          } else {
            logWarn(
              '[MissionV2] Machine removal action failed; retrying later',
              {
                sessionId: agent.sessionId,
                reason: 'agent_action_failed',
                errorName: error instanceof Error ? error.name : 'UnknownError',
              }
            );
          }
        }
      }),
      REMOVAL_ACTION_CONCURRENCY
    );
    if (!this.isCurrent(generation)) return;
    const live = this.readIdentity();
    if (!live || live.missionId !== identity.missionId) return;
    const pending = agents.flatMap((agent) => {
      const removal = getGoverningMissionMachineRemoval(live, agent);
      if (!removal || agent.archived === MissionAgentArchive.ComputerDeleted) {
        return [];
      }
      if (agent.archived) return running.has(agent.sessionId) ? [removal] : [];
      if (isSuspended(agent, MissionRemovalAction.Archive)) {
        interruptDeadlines.push(removal.deadline);
        return [];
      }
      return [removal];
    });
    const liveRemovals = this.removalsOf(live).removals;
    const registrationMayLag = liveRemovals.some(
      (removal) =>
        removal.removedAt !== undefined &&
        Date.now() - removal.removedAt < REGISTRATION_GRACE_MS
    );
    this.clearTimers();
    this.scheduleDeadline([
      ...pending.map((removal) => removal.deadline),
      ...interruptDeadlines,
    ]);
    if (pending.length > 0 || unplaced > 0 || registrationMayLag) {
      this.schedulePoll(
        pass.interrupted ? AFTER_INTERRUPT_RETRY_MS : RECONCILE_INTERVAL_MS
      );
    } else {
      this.settled = {
        key: this.removalsOf(live).key,
        at: Date.now(),
      };
      if (pass.stoppedComputerIds.size > 0) {
        this.scheduleStoppedProbe([...pass.stoppedComputerIds]);
      }
    }
  }
}

/**
 * The wake telling the orchestrator that `editor` removed `labels`; the
 * user when no one member made every removal.
 */
export function formatMachineRemovalWake(
  labels: string,
  editor: MentionableMember | undefined
): string {
  return `Automatic notice: ${editor ? formatMention(editor) : 'the user'} removed ${labels} from this workstream's machines. The machines notice in this turn says what to do; act on it now.`;
}

/**
 * A removal's wind-down starts at once, so an idle orchestrator is woken to
 * act on it (tell agents there to hand off, reassign their work) instead of
 * hearing of it at its next turn. The machines notice injected into that turn
 * carries the details, so this only names what was removed.
 */
export async function wakeOrchestratorForMachineRemoval({
  before,
  after,
  editors,
}: {
  before: MissionV2SessionTagMetadata;
  after: MissionV2SessionTagMetadata;
  /** Who made each edit from `before` to `after`; absent for the account. */
  editors: readonly (MentionableMember | undefined)[];
}): Promise<void> {
  if (after.kind !== MissionV2SessionKind.Orchestrator) return;
  const sessionId = after.missionId;
  const known = new Set(
    (before.kind === MissionV2SessionKind.Orchestrator
      ? (before.removedMachines ?? [])
      : []
    ).map(removalRecordKey)
  );
  // A removal whose machine was added back, or that a later removal of its
  // target superseded, asks nothing of the orchestrator. One whose target
  // this version can't read is still a removal the user made.
  const removals = getMissionMachineRemovalStandings(after).flatMap(
    ({ standing, removal }) =>
      !known.has(removalRecordKey(removal)) &&
      (standing === MissionMachineRemovalStanding.InForce ||
        standing === MissionMachineRemovalStanding.Unreadable)
        ? [removal]
        : []
  );
  if (removals.length === 0) return;
  const labels = removals
    .map((removal) => `\`${removal.label}\``)
    .sort()
    .join(', ');
  // Edits not yet announced share one wake; name an editor only when the
  // same member made every one of them.
  const [first, ...rest] = editors;
  const editor = rest.every((other) => other?.userId === first?.userId)
    ? first
    : undefined;
  try {
    await deliverMissionMessage({
      recipient: { sessionId, computerId: null },
      text: formatMachineRemovalWake(labels, editor),
      sender: getMissionMessageSender(after, sessionId),
      messageId: `${MACHINE_REMOVAL_WAKE_ID_PREFIX}${sessionId}:${createHash('sha256').update(removals.map(removalRecordKey).sort().join('\n')).digest('hex').slice(0, 16)}`,
      visibility: MessageVisibility.LLMOnly,
    });
  } catch (error) {
    // Best effort: the machines notice still reaches the next turn.
    logWarn(
      '[MissionV2] Failed to wake the orchestrator about a machine removal',
      {
        sessionId,
        reason: 'machine_removal_wake_failed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }
    );
  }
}

function createRemovalEnforcer(): MissionMachineRemovalEnforcer {
  return new MissionMachineRemovalEnforcer(() => {
    const session = getSessionService();
    return {
      sessionId: session.getCurrentSessionId(),
      identity: session.getMissionV2Identity(),
    };
  });
}

const removalEnforcerDescriptor = createAgentServiceDescriptor({
  name: 'MissionMachineRemovalEnforcer',
  lifecycle: 'agent',
  create: createRemovalEnforcer,
  dispose: (enforcer: MissionMachineRemovalEnforcer) => enforcer.dispose(),
});
let processEnforcer: MissionMachineRemovalEnforcer | undefined;

/** One owner per orchestrator host, including embedded daemon workers. */
export function getMissionMachineRemovalEnforcer(): MissionMachineRemovalEnforcer {
  const scoped = getAgentScopedService(removalEnforcerDescriptor);
  if (scoped) return scoped;
  processEnforcer ??= createRemovalEnforcer();
  return processEnforcer;
}
