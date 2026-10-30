import {
  AgentTurnResultKind,
  type AgentTurnOutcomeEvent,
} from '@factory/common/session';
import {
  DaemonMethodUnsupportedError,
  OperationCanceledError,
  RequestTimeoutError,
} from '@factory/daemon-sdk';
import {
  SessionNotFoundError,
  type DaemonSessionController,
} from '@factory/daemon-sdk/session';
import { DaemonGetSessionTurnOutcomeUnavailableReason } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  TaskInvocationStatus,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn } from '@factory/logging';
import { isProcessAlive } from '@factory/runtime/auth';
import {
  SessionPathReadError,
  SessionTranscriptDeadlineError,
  type AgentTurnOutcomeRecord,
} from '@factory/runtime/session-paths';
import { readSessionTurnFromTail } from '@factory/runtime/session-paths/turn';
import { assertNever } from '@factory/utils/errors';

import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import {
  getTuiDaemonAdapter,
  toHostVisiblePid,
} from '@/services/daemon/TuiDaemonAdapter';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { getSessionService } from '@/services/SessionService';
import { TASK_INVOCATION_PROCESS_LEASE_MS } from '@/services/task-invocations/constants';
import {
  TaskHostMembership,
  TaskInvocationRecoveryApplication,
  TaskOutcomeRecoveryPolicy,
  TaskOutcomeRecoveryUnavailableReason,
} from '@/services/task-invocations/enums';
import {
  applyRecoveredTaskInvocationOutcome,
  getTaskInvocationByChildSessionId,
  getTaskInvocationById,
  getUnfinishedTaskInvocationsForParent,
  isResumableTaskInvocationStatus,
  markTaskInvocationProcessObserved,
  projectTaskInvocationCompletionReason,
  reconcileTaskInvocationOutcome,
  updateTaskInvocationResultById,
} from '@/services/task-invocations/taskInvocationStore';
import type {
  DurableTurnEvidence,
  DurableTurnRecoveryRequest,
  DurableTurnRecoveryResult,
  RecoveredDurableTurnOutcome,
  RecoveredTaskInvocationOutcome,
  TaskInvocationRecoveryApplicationResult,
  TaskInvocationState,
  UnavailableDurableTurnOutcome,
} from '@/services/task-invocations/types';
import {
  readSessionFinalTextFromTranscript,
  readSessionTurnFinalTextFromMessages,
  readSessionTurnFinalTextFromTranscript,
} from '@/utils/sessionStateProgress';

/**
 * The only remote capability durable recovery is allowed to use. Narrowing
 * the controller here is the type-level half of the no-lifecycle rule: this
 * service structurally cannot load, resume, prompt, interrupt, or close a
 * child through it.
 */
type RemoteTurnOutcomeReader = Pick<
  DaemonSessionController,
  'getSessionTurnOutcome'
>;

/** Node's maximum `setTimeout` delay; anything larger is coerced to 1ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** The single absolute lifetime bounding one recovery operation. */
interface RecoveryLifetime {
  deadlineAtMs: number;
  /** The caller's own cancellation, kept separate so expiry stays distinct. */
  callerSignal?: AbortSignal;
  /** Caller cancellation linked with the deadline; handed to every layer. */
  operationSignal: AbortSignal;
  now: () => number;
  /** Whether the deadline itself, rather than the caller, ended the operation. */
  hasDeadlineFired: () => boolean;
  /** Set once the ledger write passed its final lifetime gate. */
  commitStarted: boolean;
}

interface TaskInvocationOutcomeServiceDeps {
  getDelegation: (
    machineId?: string
  ) => Pick<
    DelegationCore,
    'closeSession' | 'interruptSession' | 'listOpenedSessionIds' | 'loadSession'
  >;
  readLocalOutcome: (
    sessionId: string,
    turnId: string
  ) => Promise<AgentTurnOutcomeEvent | null>;
  readFinalTextFromTranscript: (sessionId: string) => Promise<string>;
  readTurnFinalTextFromTranscript: (
    sessionId: string,
    turnId: string
  ) => Promise<string>;
  reconcileOutcome: typeof reconcileTaskInvocationOutcome;
  persistResult: typeof updateTaskInvocationResultById;
  getUnfinishedInvocations: typeof getUnfinishedTaskInvocationsForParent;
  markProcessObserved: typeof markTaskInvocationProcessObserved;
  getInvocationById: typeof getTaskInvocationById;
  getLatestInvocationForChild: typeof getTaskInvocationByChildSessionId;
  applyRecoveredOutcome: typeof applyRecoveredTaskInvocationOutcome;
  resolveTranscriptPath: (sessionId: string) => string | null;
  /** Strictly passive: returns null rather than connecting or waking. */
  getConnectedRemoteReader: (
    machineId: string
  ) => RemoteTurnOutcomeReader | null;
  connectRemoteReader: (
    machineId: string,
    options: { signal?: AbortSignal }
  ) => Promise<RemoteTurnOutcomeReader>;
  /** Pid of the local daemon whose membership `getDelegation()` reports. */
  getReachedDaemonPid: () => number | undefined;
  /** Pid of this process when it is the daemon supplying local membership. */
  getOwnDaemonPid: () => number | undefined;
  isProcessAlive: (pid: number) => boolean;
}

function buildDefaultDeps(): TaskInvocationOutcomeServiceDeps {
  return {
    getDelegation: (machineId) => new DelegationCore(machineId),
    readLocalOutcome: (sessionId, turnId) =>
      getSessionService().readAgentTurnOutcome({ sessionId, turnId }),
    readFinalTextFromTranscript: readSessionFinalTextFromTranscript,
    readTurnFinalTextFromTranscript: readSessionTurnFinalTextFromTranscript,
    reconcileOutcome: reconcileTaskInvocationOutcome,
    persistResult: updateTaskInvocationResultById,
    getUnfinishedInvocations: getUnfinishedTaskInvocationsForParent,
    markProcessObserved: markTaskInvocationProcessObserved,
    getInvocationById: getTaskInvocationById,
    getLatestInvocationForChild: getTaskInvocationByChildSessionId,
    applyRecoveredOutcome: applyRecoveredTaskInvocationOutcome,
    resolveTranscriptPath: (sessionId) =>
      getSessionService().getSessionTranscriptPath(sessionId),
    getConnectedRemoteReader: (machineId) =>
      getRemoteComputerDaemonService().getConnectedControllerForMachineId(
        machineId
      ),
    connectRemoteReader: (machineId, options) =>
      getRemoteComputerDaemonService().getControllerForMachineId(
        machineId,
        options
      ),
    getReachedDaemonPid: () => getTuiDaemonAdapter().getHostingDaemonPid(),
    getOwnDaemonPid: () => toHostVisiblePid(process.pid),
    isProcessAlive,
  };
}

type DaemonAgentTurnOutcome = NonNullable<
  Awaited<ReturnType<DelegationCore['loadSession']>>['agentTurnOutcome']
>;

/** Normalize the daemon's validated wire shape to the shared JSONL type. */
function normalizeAgentTurnOutcome(
  outcome: DaemonAgentTurnOutcome | null | undefined
): AgentTurnOutcomeEvent | null {
  if (!outcome) {
    return null;
  }
  switch (outcome.resultKind) {
    case 'structured':
      return {
        type: 'agent_turn_outcome',
        turnId: outcome.turnId,
        reason: outcome.reason,
        resultKind: AgentTurnResultKind.Structured,
        result: outcome.result,
        schemaFingerprint: outcome.schemaFingerprint,
      };
    case 'text':
      return {
        type: 'agent_turn_outcome',
        turnId: outcome.turnId,
        reason: outcome.reason,
        resultKind: AgentTurnResultKind.Text,
      };
    case 'null':
      return {
        type: 'agent_turn_outcome',
        turnId: outcome.turnId,
        reason: outcome.reason,
        resultKind: AgentTurnResultKind.Null,
      };
    default:
      return assertNever(outcome);
  }
}

/**
 * Owns durable Task turn recovery across local and remote child sessions.
 * Callers decide how to present or deliver the recovered result; this service
 * centralizes exact-outcome lookup, ledger reconciliation, output extraction,
 * and machine-aware lifecycle cleanup.
 */
export class TaskInvocationOutcomeService {
  private readonly deps: TaskInvocationOutcomeServiceDeps;

  constructor(deps: Partial<TaskInvocationOutcomeServiceDeps> = {}) {
    this.deps = { ...buildDefaultDeps(), ...deps };
  }

  private async getActiveSessionIds(
    machineId: string | undefined
  ): Promise<ReadonlySet<string> | undefined> {
    try {
      return new Set(
        await this.deps.getDelegation(machineId).listOpenedSessionIds()
      );
    } catch (error) {
      logWarn('[Agent] Task process membership lookup failed', {
        machineId,
        cause: error,
      });
      return undefined;
    }
  }

  private isProcessLeaseExpired(
    invocation: TaskInvocationState,
    now: number
  ): boolean {
    const leaseStartedAt = invocation.processObservedAt ?? invocation.updatedAt;
    return now - leaseStartedAt >= TASK_INVOCATION_PROCESS_LEASE_MS;
  }

  /**
   * Classify the membership a child is missing from. A remote child's
   * membership always comes from its own machine. Every local host shares the
   * ledger but runs its own daemon, so only the daemon that hosted the child,
   * or that daemon's death, speaks for a local child.
   */
  private classifyHostMembership(
    invocation: TaskInvocationState,
    membershipDaemonPid: number | undefined
  ): TaskHostMembership {
    const { machineId, hostPid } = invocation;
    if (machineId !== undefined) {
      return TaskHostMembership.Authoritative;
    }
    if (hostPid === undefined || membershipDaemonPid === undefined) {
      return TaskHostMembership.Unknown;
    }
    return hostPid === membershipDaemonPid || !this.deps.isProcessAlive(hostPid)
      ? TaskHostMembership.Authoritative
      : TaskHostMembership.ForeignHostAlive;
  }

  /**
   * Reconcile active ledger generations against authoritative daemon process
   * membership. A reachable daemon proves absence immediately for Running
   * work it hosted (see `classifyHostMembership`). A live foreign
   * host or unreachable membership cannot prove an exit. Pending launches
   * and unknown hosts use a bounded lease instead.
   *
   * `localActiveSessionIds` lets a caller running inside the local daemon
   * supply that daemon's own membership directly, since it cannot reach
   * itself through the client adapter. It only ever answers for rows without
   * a `machineId`; remote rows are still resolved against their own machine.
   */
  async reconcileStaleInvocations(
    parentSessionId: string,
    now?: number,
    options?: { localActiveSessionIds?: ReadonlySet<string> }
  ): Promise<void> {
    const invocations = this.deps.getUnfinishedInvocations(parentSessionId);
    const byMachine = new Map<string | undefined, TaskInvocationState[]>();
    for (const invocation of invocations) {
      const group = byMachine.get(invocation.machineId) ?? [];
      group.push(invocation);
      byMachine.set(invocation.machineId, group);
    }

    for (const [machineId, machineInvocations] of byMachine) {
      const localActiveSessionIds =
        machineId === undefined ? options?.localActiveSessionIds : undefined;
      const activeSessionIds =
        localActiveSessionIds ?? (await this.getActiveSessionIds(machineId));
      const membershipDaemonPid =
        machineId !== undefined
          ? undefined
          : localActiveSessionIds
            ? this.deps.getOwnDaemonPid()
            : this.deps.getReachedDaemonPid();
      const observedAt = now ?? Date.now();

      for (const invocation of machineInvocations) {
        if (activeSessionIds?.has(invocation.childSessionId)) {
          await this.deps.markProcessObserved(
            invocation.taskInvocationId,
            observedAt
          );
          continue;
        }
        if (!activeSessionIds) {
          continue;
        }
        const hostMembership = this.classifyHostMembership(
          invocation,
          membershipDaemonPid
        );
        if (hostMembership === TaskHostMembership.ForeignHostAlive) {
          continue;
        }
        const leaseExpired = this.isProcessLeaseExpired(invocation, observedAt);
        const authoritativeAbsence =
          invocation.status === TaskInvocationStatus.Running &&
          hostMembership === TaskHostMembership.Authoritative;
        if (!authoritativeAbsence && !leaseExpired) {
          continue;
        }
        const reconciled = await this.deps.reconcileOutcome({
          taskInvocationId: invocation.taskInvocationId,
          completionReason: AgentTurnCompletionReason.ProcessExit,
          // Membership and the ledger snapshot can both age while awaiting
          // the daemon or the store lock. A newer liveness write wins; prompt
          // acceptance, the only writer of Running and hostPid, renews it too.
          shouldReconcile: (current) =>
            (current.processObservedAt ?? current.updatedAt) ===
            (invocation.processObservedAt ?? invocation.updatedAt),
        });
        if (
          reconciled?.completionReason === AgentTurnCompletionReason.ProcessExit
        ) {
          logInfo('[Agent] Settled stale task invocation', {
            sessionId: parentSessionId,
            taskId: invocation.taskInvocationId,
            machineId,
            pid: invocation.hostPid,
            reason: authoritativeAbsence ? 'absent_from_host' : 'lease_expired',
          });
        }
      }
    }
  }

  /**
   * Settle a local or remote child turn when its completion notification never
   * arrived. An exact durable outcome settles the turn, while explicit session
   * absence becomes a process exit and unknown state remains recoverable.
   */
  async reconcileOwedTurn(
    invocation: TaskInvocationState
  ): Promise<AgentTurnCompletionReason | undefined> {
    const { promptMessageId, taskInvocationId } = invocation;
    if (!promptMessageId) {
      return undefined;
    }

    let recovered: RecoveredTaskInvocationOutcome;
    try {
      recovered = await this.recover({
        invocation,
        readFinalOutput: false,
      });
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) {
        throw error;
      }
      await this.deps.reconcileOutcome({
        taskInvocationId,
        completionReason: AgentTurnCompletionReason.ProcessExit,
      });
      return AgentTurnCompletionReason.ProcessExit;
    }
    const completionReason =
      recovered.outcome?.reason ??
      (!isResumableTaskInvocationStatus(invocation.status)
        ? recovered.completionReason
        : undefined);
    if (completionReason) {
      // recover() reconciled the ledger status; the exact turn's output is
      // only in the remote transcript, so copy it locally too or a later
      // TaskOutput on this record reads nothing.
      try {
        const withOutput = await this.recover({
          invocation,
          reconcile: false,
        });
        if (withOutput.finalOutput.trim()) {
          await this.deps.persistResult({
            taskInvocationId,
            completionReason,
            finalOutput: withOutput.finalOutput,
          });
        }
      } catch {
        // The durable completion still settles the caller. A later probe can
        // retry copying output after a transient transcript or write failure.
      }
      return completionReason;
    }
    return undefined;
  }

  async recover({
    invocation,
    requiresStructuredOutcome = false,
    readFinalOutput = true,
    reconcile = true,
  }: {
    invocation: TaskInvocationState;
    requiresStructuredOutcome?: boolean;
    readFinalOutput?: boolean;
    reconcile?: boolean;
  }): Promise<RecoveredTaskInvocationOutcome> {
    const { promptMessageId } = invocation;
    let outcome: AgentTurnOutcomeEvent | null = null;
    let remoteSessionLoaded = false;
    let remoteTurnInProgress: boolean | undefined;
    let remoteWorkingState: DroidWorkingState | undefined;
    let remoteMessages: Awaited<
      ReturnType<DelegationCore['loadSession']>
    >['session']['messages'] = [];
    const canUsePersistedOutcome =
      !requiresStructuredOutcome &&
      !isResumableTaskInvocationStatus(invocation.status) &&
      invocation.completionReason !== undefined &&
      (!invocation.machineId ||
        !readFinalOutput ||
        invocation.finalOutput !== undefined) &&
      !(
        invocation.completionReason === AgentTurnCompletionReason.ProcessExit &&
        invocation.daemonReapedAt !== undefined
      );

    if (promptMessageId && !canUsePersistedOutcome) {
      if (invocation.machineId) {
        // A terminal textual remote result is deliberately copied into the
        // local invocation ledger. Reuse it without waking its owning machine.
        const canUsePersistedRemoteText =
          !requiresStructuredOutcome &&
          !isResumableTaskInvocationStatus(invocation.status) &&
          Boolean(invocation.finalOutput?.trim());
        if (!canUsePersistedRemoteText) {
          const loaded = await this.deps
            .getDelegation(invocation.machineId)
            .loadSession({
              sessionId: invocation.childSessionId,
              agentTurnOutcomeTurnId: promptMessageId,
              ...(readFinalOutput && { loadAllMessages: true }),
              // This is internal recovery, not a user-initiated TUI resume.
              sessionOriginHint: undefined,
            });
          remoteSessionLoaded = true;
          remoteMessages = loaded.session.messages;
          outcome = normalizeAgentTurnOutcome(loaded.agentTurnOutcome);
          remoteWorkingState = loaded.workingState;
          // Treat an unreported working state as "still running": a daemon
          // that predates both load-time fields must not be read as evidence
          // that a turn is dead.
          remoteTurnInProgress =
            loaded.workingState !== undefined
              ? loaded.workingState !== DroidWorkingState.Idle
              : loaded.isAgentLoopInProgress !== false;
        }
      } else {
        outcome = await this.deps.readLocalOutcome(
          invocation.childSessionId,
          promptMessageId
        );
      }
    }

    if (outcome && reconcile) {
      await this.deps.reconcileOutcome({
        taskInvocationId: invocation.taskInvocationId,
        completionReason: outcome.reason,
        exact: true,
      });
    }

    let finalOutput = invocation.finalOutput ?? '';
    if (readFinalOutput) {
      if (invocation.machineId && remoteSessionLoaded) {
        const recoveredFinalOutput = promptMessageId
          ? readSessionTurnFinalTextFromMessages(
              remoteMessages,
              promptMessageId
            )
          : '';
        // A resumed remote child may still carry the previous turn's copied
        // output while its ledger is Running. Once this exact turn was loaded,
        // never let that stale text replace the current result. A terminal
        // record may still use its durable copy if message hydration is empty.
        if (
          recoveredFinalOutput.trim() ||
          invocation.finalOutput === undefined ||
          isResumableTaskInvocationStatus(invocation.status)
        ) {
          finalOutput = recoveredFinalOutput;
        }
      } else if (
        !invocation.machineId &&
        invocation.finalOutput === undefined
      ) {
        finalOutput = promptMessageId
          ? await this.deps.readTurnFinalTextFromTranscript(
              invocation.childSessionId,
              promptMessageId
            )
          : await this.deps.readFinalTextFromTranscript(
              invocation.childSessionId
            );
      }
    }

    return {
      outcome,
      completionReason: outcome?.reason ?? invocation.completionReason,
      finalOutput,
      remoteSessionLoaded,
      ...(remoteTurnInProgress !== undefined && { remoteTurnInProgress }),
      ...(remoteWorkingState !== undefined && { remoteWorkingState }),
    };
  }

  /**
   * Recover one exact child turn's durable report and reconcile it onto the
   * selected Task generation, without ever running the child again.
   *
   * The operation is deliberately in two halves. Evidence acquisition reads
   * only: a local transcript, or the owning daemon's disk-only outcome route
   * under the caller's policy. Application then re-derives the generation and
   * lifetime inside the store's serialized mutation owner, so evidence that
   * arrived after a resume or after the budget expired is discarded rather
   * than written.
   *
   * Every failure mode answers `unavailable`, including a ledger that cannot
   * be read, locked, or written. A missing, malformed, conflicting,
   * mismatched, or unanchored receipt is the absence of evidence, never a
   * success, a death, or an unknown task, and the caller keeps whatever
   * terminal reason and output it already had.
   *
   * `deadlineAtMs` bounds the whole operation, not merely the steps that
   * accept a timeout; see `createOperationLifetime`.
   */
  async recoverDurableTurnOutcome(
    request: DurableTurnRecoveryRequest
  ): Promise<DurableTurnRecoveryResult> {
    const { lifetime, released, dispose } =
      this.createOperationLifetime(request);
    try {
      const work = this.runDurableTurnRecovery(request, lifetime);
      // Settling on the released signal is the backstop for a layer that
      // ignores its signal or blocks on a lock. Abandoning the work that way
      // is safe because the guarded application re-tests this same lifetime
      // inside the store's mutator, at the durable commit boundary.
      void work.catch(() => {});
      const finished = await Promise.race([
        work,
        released.then(() => undefined),
      ]);
      if (finished) {
        return finished;
      }
      // A write that passed its commit gate is durable even if the deadline
      // fired during the synchronous save; reporting it as expired would
      // contradict the ledger.
      if (lifetime.commitStarted) {
        return await work;
      }
      return (
        this.checkLifetime(lifetime) ??
        this.unavailable(TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded)
      );
    } finally {
      dispose();
    }
  }

  private async runDurableTurnRecovery(
    request: DurableTurnRecoveryRequest,
    lifetime: RecoveryLifetime
  ): Promise<DurableTurnRecoveryResult> {
    const expired = this.checkLifetime(lifetime);
    if (expired) {
      return expired;
    }

    const snapshot = this.selectEligibleGeneration(request, lifetime);
    if (!('invocation' in snapshot)) {
      return snapshot;
    }

    const evidence = await this.collectDurableTurnEvidence(
      request,
      snapshot.invocation,
      lifetime
    );
    if (evidence.status === 'unavailable') {
      return this.readCachedRemoteReport(request, lifetime) ?? evidence;
    }

    return await this.applyDurableTurnEvidence(request, evidence, lifetime);
  }

  /**
   * Build the one lifetime that bounds this operation and the signal every
   * layer below it receives.
   *
   * The deadline is enforced here rather than delegated to the caller:
   * `request.signal` is optional, so a caller that supplies only an absolute
   * deadline must still be released at it even while an auth, connect, wake,
   * or read step is in flight. Linking the deadline into one derived signal,
   * rather than only racing the work against it, is what keeps the
   * guarantees below intact: the connection manager drops this waiter alone,
   * a shared setup another consumer still needs is left running, and a wake
   * the backend already accepted is left to finish.
   *
   * `released` settles as soon as that signal aborts, for either reason.
   */
  private createOperationLifetime(request: DurableTurnRecoveryRequest): {
    lifetime: RecoveryLifetime;
    released: Promise<void>;
    dispose: () => void;
  } {
    const now = request.now ?? Date.now;
    const callerSignal = request.signal;
    const controller = new AbortController();
    let deadlineFired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onCallerAbort = () => controller.abort();

    const remainingMs = request.deadlineAtMs - now();
    if (remainingMs <= 0) {
      deadlineFired = true;
      controller.abort();
    } else if (callerSignal?.aborted) {
      controller.abort();
    } else {
      // Node coerces a delay above the 32-bit maximum to 1ms, which would fire
      // a far-future deadline immediately. Clamping is enough on its own: every
      // recovery caller's budget tops out at 20 minutes, orders of magnitude
      // below the clamp, so a deadline can never be cut short by it.
      timer = setTimeout(
        () => {
          deadlineFired = true;
          controller.abort();
        },
        Math.min(remainingMs, MAX_TIMER_DELAY_MS)
      );
      timer.unref?.();
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    }

    const released = new Promise<void>((resolve) => {
      if (controller.signal.aborted) {
        resolve();
        return;
      }
      controller.signal.addEventListener('abort', () => resolve(), {
        once: true,
      });
    });

    return {
      released,
      lifetime: {
        deadlineAtMs: request.deadlineAtMs,
        ...(callerSignal && { callerSignal }),
        operationSignal: controller.signal,
        now,
        hasDeadlineFired: () => deadlineFired,
        commitStarted: false,
      },
      dispose: () => {
        if (timer) {
          clearTimeout(timer);
        }
        callerSignal?.removeEventListener('abort', onCallerAbort);
      },
    };
  }

  /**
   * Resolve the exact supplied handle to the generation that currently owns
   * the child turn. A handle that does not match the caller's parent, child,
   * or prompt is not "some other task" the caller may see: it is no task.
   *
   * A ledger that cannot be read is a different answer again. It is reported
   * as a failed read carrying its cause, never as a nonexistent handle: the
   * caller must be able to retry rather than conclude the task never existed.
   */
  private selectEligibleGeneration(
    request: DurableTurnRecoveryRequest,
    lifetime: RecoveryLifetime
  ): { invocation: TaskInvocationState } | UnavailableDurableTurnOutcome {
    let invocation: TaskInvocationState | undefined;
    let latest: TaskInvocationState | undefined;
    try {
      invocation = this.deps.getInvocationById(request.taskInvocationId);
      latest = this.deps.getLatestInvocationForChild(request.childSessionId);
    } catch (error) {
      return this.classifyOperationFailure(
        error,
        request,
        lifetime,
        'ledger selection'
      );
    }

    if (
      !invocation ||
      invocation.parentSessionId !== request.parentSessionId ||
      invocation.childSessionId !== request.childSessionId ||
      invocation.promptMessageId !== request.promptMessageId ||
      invocation.machineId !== request.machineId
    ) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.InvocationNotFound
      );
    }
    if (latest?.taskInvocationId !== invocation.taskInvocationId) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.GenerationChanged
      );
    }
    return { invocation };
  }

  /**
   * A remote child's terminal report already copied into the ledger, used
   * only when the owning daemon could not answer. An exact receipt read from
   * the daemon still wins when it is reachable, since it can correct an
   * inferred exit; this fallback just keeps a dropped connection from hiding
   * a report this client already holds. The generation is re-selected because
   * a resume may have started while the remote read was in flight.
   */
  private readCachedRemoteReport(
    request: DurableTurnRecoveryRequest,
    lifetime: RecoveryLifetime
  ): RecoveredDurableTurnOutcome | undefined {
    if (!request.machineId) {
      return undefined;
    }
    const current = this.selectEligibleGeneration(request, lifetime);
    if (!('invocation' in current)) {
      return undefined;
    }
    const { invocation } = current;
    if (
      isResumableTaskInvocationStatus(invocation.status) ||
      !invocation.completionReason ||
      !invocation.finalOutput?.trim()
    ) {
      return undefined;
    }
    return {
      status: 'recovered',
      completionReason: invocation.completionReason,
      finalOutput: invocation.finalOutput,
      invocation,
    };
  }

  private async collectDurableTurnEvidence(
    request: DurableTurnRecoveryRequest,
    invocation: TaskInvocationState,
    lifetime: RecoveryLifetime
  ): Promise<DurableTurnEvidence> {
    return invocation.machineId
      ? await this.readRemoteTurnEvidence(
          request,
          invocation.machineId,
          lifetime
        )
      : await this.readLocalTurnEvidence(request, lifetime);
  }

  /**
   * Read one exact turn's receipt and report from the child's own transcript.
   *
   * Both reads are bounded by the operation's single deadline and signal, so
   * a large transcript stops part way through instead of outliving its
   * caller. A validated receipt alone is not enough: the turn's own prompt
   * must also be present, or an empty answer and an unattributable one would
   * be indistinguishable.
   */
  private async readLocalTurnEvidence(
    request: DurableTurnRecoveryRequest,
    lifetime: RecoveryLifetime
  ): Promise<DurableTurnEvidence> {
    try {
      // Resolving the path scans the sessions directory, so it can fail like
      // the read itself and must be classified the same way.
      const sessionPath = this.deps.resolveTranscriptPath(
        request.childSessionId
      );
      if (!sessionPath) {
        return this.unavailable(
          TaskOutcomeRecoveryUnavailableReason.EvidenceMissing
        );
      }
      const { outcome: receipt, finalOutput } = await readSessionTurnFromTail({
        sessionPath,
        turnMessageId: request.promptMessageId,
        deadlineAtMs: lifetime.deadlineAtMs,
        now: lifetime.now,
        signal: lifetime.operationSignal,
      });
      const outcome = this.toAttributedOutcome(receipt, request);
      if (!outcome || finalOutput === null) {
        return this.unavailable(
          TaskOutcomeRecoveryUnavailableReason.EvidenceMissing
        );
      }
      return {
        status: 'available',
        outcome,
        finalOutput,
        source: 'local',
      };
    } catch (error) {
      return this.classifyOperationFailure(
        error,
        request,
        lifetime,
        'transcript read'
      );
    }
  }

  /**
   * Read one exact turn's outcome from the owning daemon's disk.
   *
   * The remote budget is whatever is left of the operation's one deadline, so
   * connecting or waking spends the same allowance as the read itself and no
   * layer restarts it. A peer that lacks the route is unsupported, which is
   * an absent answer; it never falls back to loading the child's session.
   */
  private async readRemoteTurnEvidence(
    request: DurableTurnRecoveryRequest,
    machineId: string,
    lifetime: RecoveryLifetime
  ): Promise<DurableTurnEvidence> {
    const resolved = await this.resolveRemoteReader(
      request,
      machineId,
      lifetime
    );
    if (!('reader' in resolved)) {
      return resolved;
    }
    const { reader } = resolved;

    const remainingMs = lifetime.deadlineAtMs - lifetime.now();
    if (remainingMs <= 0) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded
      );
    }

    try {
      const result = await reader.getSessionTurnOutcome(
        {
          sessionId: request.childSessionId,
          turnId: request.promptMessageId,
          timeoutMs: remainingMs,
        },
        { signal: lifetime.operationSignal }
      );
      if (
        result.sessionId !== request.childSessionId ||
        result.turnId !== request.promptMessageId
      ) {
        return this.unavailable(
          TaskOutcomeRecoveryUnavailableReason.EvidenceMissing
        );
      }
      if (result.status === 'unavailable') {
        return this.unavailable(
          result.reason ===
            DaemonGetSessionTurnOutcomeUnavailableReason.DeadlineExceeded
            ? TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded
            : TaskOutcomeRecoveryUnavailableReason.EvidenceMissing
        );
      }
      const outcome = normalizeAgentTurnOutcome(result.outcome);
      if (!outcome || outcome.turnId !== request.promptMessageId) {
        return this.unavailable(
          TaskOutcomeRecoveryUnavailableReason.EvidenceMissing
        );
      }
      return {
        status: 'available',
        outcome,
        finalOutput: result.finalOutput,
        source: 'remote',
      };
    } catch (error) {
      return this.classifyOperationFailure(
        error,
        request,
        lifetime,
        'remote read'
      );
    }
  }

  private async resolveRemoteReader(
    request: DurableTurnRecoveryRequest,
    machineId: string,
    lifetime: RecoveryLifetime
  ): Promise<
    { reader: RemoteTurnOutcomeReader } | UnavailableDurableTurnOutcome
  > {
    const connected = this.deps.getConnectedRemoteReader(machineId);
    if (connected) {
      return { reader: connected };
    }
    if (request.policy === TaskOutcomeRecoveryPolicy.PassiveRemote) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.RemoteUnreachable
      );
    }
    const expired = this.checkLifetime(lifetime);
    if (expired) {
      return expired;
    }
    try {
      return {
        reader: await this.deps.connectRemoteReader(machineId, {
          signal: lifetime.operationSignal,
        }),
      };
    } catch (error) {
      return this.classifyOperationFailure(
        error,
        request,
        lifetime,
        'remote connect'
      );
    }
  }

  /**
   * Commit recovered evidence under the store's generation fence.
   *
   * A local child's report is not copied into the ledger: its transcript
   * already holds it, and duplicating it would create a second source of
   * truth to keep in sync. A remote child's report has nowhere else to live
   * once its machine is unreachable, which is the existing cached-output
   * exception rather than a new one.
   */
  private async applyDurableTurnEvidence(
    request: DurableTurnRecoveryRequest,
    evidence: Extract<DurableTurnEvidence, { status: 'available' }>,
    lifetime: RecoveryLifetime
  ): Promise<DurableTurnRecoveryResult> {
    let applied: TaskInvocationRecoveryApplicationResult;
    try {
      applied = await this.deps.applyRecoveredOutcome({
        taskInvocationId: request.taskInvocationId,
        childSessionId: request.childSessionId,
        promptMessageId: request.promptMessageId,
        completionReason: evidence.outcome.reason,
        ...(evidence.source === 'remote' && {
          finalOutput: evidence.finalOutput,
        }),
        isOperationActive: () => this.checkLifetime(lifetime) === undefined,
        onCommit: () => {
          lifetime.commitStarted = true;
        },
        // The gates keyed off `isOperationActive` are the correctness fence
        // at the commit boundary; the signal is what stops the work before
        // it, so an expired operation neither holds its place in the lock
        // queues nor performs the read that follows winning them.
        signal: lifetime.operationSignal,
      });
    } catch (error) {
      // A ledger that cannot be locked, read, or written leaves the record
      // exactly as it was. That is a failed write to retry, not a verdict
      // about the turn, so nothing terminal is invented here.
      return this.classifyOperationFailure(
        error,
        request,
        lifetime,
        'ledger application'
      );
    }

    switch (applied.application) {
      case TaskInvocationRecoveryApplication.Applied:
        return applied.invocation
          ? {
              status: 'recovered',
              completionReason:
                applied.invocation.completionReason ?? evidence.outcome.reason,
              outcome: evidence.outcome,
              // The ledger is the authority once the write has run: when a
              // cached remote report survived an empty recovered answer, the
              // caller must be handed the report that survived, not the empty
              // text that could not replace it.
              finalOutput:
                evidence.source === 'remote'
                  ? (applied.invocation.finalOutput ?? evidence.finalOutput)
                  : evidence.finalOutput,
              invocation: applied.invocation,
            }
          : this.unavailable(
              TaskOutcomeRecoveryUnavailableReason.InvocationNotFound
            );
      case TaskInvocationRecoveryApplication.GenerationChanged:
        return this.unavailable(
          TaskOutcomeRecoveryUnavailableReason.GenerationChanged
        );
      case TaskInvocationRecoveryApplication.Expired:
        return (
          this.checkLifetime(lifetime) ??
          this.unavailable(
            TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded
          )
        );
      case TaskInvocationRecoveryApplication.NotFound:
        return this.unavailable(
          TaskOutcomeRecoveryUnavailableReason.InvocationNotFound
        );
      default:
        return assertNever(applied.application);
    }
  }

  /**
   * Convert a validated transcript receipt into an attributed outcome, or
   * null when it is missing, carries an unknown reason, or belongs to another
   * turn. A receipt for a different turn is evidence about something else.
   */
  private toAttributedOutcome(
    receipt: AgentTurnOutcomeRecord | null,
    request: DurableTurnRecoveryRequest
  ): AgentTurnOutcomeEvent | null {
    if (!receipt || receipt.turnId !== request.promptMessageId) {
      return null;
    }
    const reason = projectTaskInvocationCompletionReason(receipt.reason);
    if (!reason) {
      return null;
    }
    switch (receipt.resultKind) {
      case 'structured':
        return {
          type: 'agent_turn_outcome',
          turnId: receipt.turnId,
          reason,
          resultKind: AgentTurnResultKind.Structured,
          result: receipt.result,
          schemaFingerprint: receipt.schemaFingerprint,
        };
      case 'text':
        return {
          type: 'agent_turn_outcome',
          turnId: receipt.turnId,
          reason,
          resultKind: AgentTurnResultKind.Text,
        };
      case 'null':
        return {
          type: 'agent_turn_outcome',
          turnId: receipt.turnId,
          reason,
          resultKind: AgentTurnResultKind.Null,
        };
      default:
        return assertNever(receipt);
    }
  }

  /** The operation's expiry state, or undefined while it is still live. */
  private checkLifetime(
    lifetime: RecoveryLifetime
  ): UnavailableDurableTurnOutcome | undefined {
    if (lifetime.callerSignal?.aborted) {
      return this.unavailable(TaskOutcomeRecoveryUnavailableReason.Canceled);
    }
    if (
      lifetime.hasDeadlineFired() ||
      lifetime.now() >= lifetime.deadlineAtMs
    ) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded
      );
    }
    return undefined;
  }

  /**
   * Classify any failed step of the operation without flattening it.
   *
   * Expiry and cancellation are checked first because a timed-out or aborted
   * step surfaces as whatever the layer that noticed throws. Everything after
   * that keeps its own class: an unsupported peer, absent evidence, and an
   * auth, I/O, or protocol failure are three different answers, and none of
   * them means the task is unknown or the child is dead. This is the single
   * exit for ledger, transcript, and transport failures alike, which is what
   * lets the method promise that every failure mode answers unavailable.
   */
  private classifyOperationFailure(
    error: unknown,
    request: DurableTurnRecoveryRequest,
    lifetime: RecoveryLifetime,
    operation: string
  ): UnavailableDurableTurnOutcome {
    const expired = this.checkLifetime(lifetime);
    if (expired) {
      return { ...expired, cause: error };
    }
    if (
      error instanceof RequestTimeoutError ||
      error instanceof SessionTranscriptDeadlineError
    ) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded,
        error
      );
    }
    if (error instanceof OperationCanceledError) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.Canceled,
        error
      );
    }
    if (error instanceof DaemonMethodUnsupportedError) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.Unsupported,
        error
      );
    }
    if (
      error instanceof SessionPathReadError ||
      error instanceof SessionNotFoundError
    ) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.EvidenceMissing,
        error
      );
    }
    logWarn('[Agent] Durable turn recovery step failed', {
      operation,
      taskId: request.taskInvocationId,
      parentId: request.parentSessionId,
      sessionId: request.childSessionId,
      messageId: request.promptMessageId,
      ...(request.machineId && { machineId: request.machineId }),
      cause: error,
    });
    return this.unavailable(
      TaskOutcomeRecoveryUnavailableReason.ReadFailed,
      error
    );
  }

  private unavailable(
    reason: TaskOutcomeRecoveryUnavailableReason,
    cause?: unknown
  ): UnavailableDurableTurnOutcome {
    return {
      status: 'unavailable',
      reason,
      ...(cause !== undefined && { cause }),
    };
  }

  /** Close a Task child on its owning daemon. */
  async closeSession(invocation: TaskInvocationState): Promise<void> {
    await this.deps
      .getDelegation(invocation.machineId)
      .closeSession(invocation.childSessionId);
  }

  /**
   * Settle an incomplete program-owned Task during REPL cleanup. A durable
   * exact outcome wins; otherwise the still-current invocation is cancelled.
   * Returns whether the current invocation is cancelled and needs settlement.
   */
  async closeIncompleteInvocation(
    invocation: TaskInvocationState,
    isStillLatest: () => boolean
  ): Promise<boolean> {
    if (!isStillLatest()) {
      return false;
    }
    if (!isResumableTaskInvocationStatus(invocation.status)) {
      if (
        invocation.runInBackground &&
        invocation.completionReason === AgentTurnCompletionReason.Cancelled
      ) {
        // Admission can abort before a child exists. Use disk-only evidence,
        // not loadSession(), to let an exact completion beat cancellation.
        const recovered = invocation.promptMessageId
          ? await this.recoverDurableTurnOutcome({
              parentSessionId: invocation.parentSessionId,
              taskInvocationId: invocation.taskInvocationId,
              childSessionId: invocation.childSessionId,
              promptMessageId: invocation.promptMessageId,
              machineId: invocation.machineId,
              policy: TaskOutcomeRecoveryPolicy.PassiveRemote,
              deadlineAtMs: Date.now() + 5_000,
            })
          : undefined;
        if (
          recovered?.status === 'recovered' &&
          recovered.outcome &&
          isStillLatest()
        ) {
          await this.deps.reconcileOutcome({
            taskInvocationId: invocation.taskInvocationId,
            completionReason: recovered.outcome.reason,
            exact: true,
          });
        }
        return (
          isStillLatest() &&
          (recovered?.status === 'recovered'
            ? (recovered.outcome?.reason ?? recovered.completionReason)
            : invocation.completionReason) ===
            AgentTurnCompletionReason.Cancelled
        );
      }
      if (isStillLatest()) {
        await this.closeSession(invocation);
      }
      return false;
    }

    const recovered = await this.recover({
      invocation,
      readFinalOutput: false,
    });
    const delegation = this.deps.getDelegation(invocation.machineId);
    if (!recovered.outcome) {
      if (!isStillLatest()) {
        return false;
      }
      await delegation
        .interruptSession(invocation.childSessionId)
        .catch((error) => {
          logWarn('[Agent] Failed to interrupt incomplete Task', {
            sessionId: invocation.childSessionId,
            cause: error,
          });
        });
      if (!isStillLatest()) {
        return false;
      }
      await delegation.closeSession(invocation.childSessionId);
      if (!isStillLatest()) {
        return false;
      }
      const settled = await this.deps.reconcileOutcome({
        taskInvocationId: invocation.taskInvocationId,
        completionReason: AgentTurnCompletionReason.Cancelled,
      });
      return settled?.completionReason === AgentTurnCompletionReason.Cancelled;
    }

    if (isStillLatest()) {
      await delegation.closeSession(invocation.childSessionId);
    }
    return false;
  }
}

let taskInvocationOutcomeService: TaskInvocationOutcomeService | undefined;

/** Process-wide Task outcome recovery service. */
export function getTaskInvocationOutcomeService(): TaskInvocationOutcomeService {
  taskInvocationOutcomeService ??= new TaskInvocationOutcomeService();
  return taskInvocationOutcomeService;
}
