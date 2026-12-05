import {
  AgentTurnResultKind,
  type AgentTurnOutcomeEvent,
} from '@factory/common/session';
import {
  AgentTurnCompletionReason,
  TaskInvocationStatus,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn } from '@factory/logging';
import { isProcessAlive } from '@factory/runtime/host';
import {
  SessionPathReadError,
  SessionTranscriptDeadlineError,
  type AgentTurnOutcomeRecord,
} from '@factory/runtime/session-paths';
import { readSessionTurnFromTail } from '@factory/runtime/session-paths/turn';
import { assertNever } from '@factory/utils/errors';

import {
  getTuiDaemonAdapter,
  toHostVisiblePid,
} from '@/services/daemon/TuiDaemonAdapter';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { getSessionService } from '@/services/SessionService';
import {
  TaskHostMembership,
  TaskInvocationRecoveryApplication,
  TaskOutcomeRecoveryUnavailableReason,
} from '@/services/task-invocations/enums';
import {
  applyRecoveredTaskInvocationOutcome,
  endTaskInvocation,
  getTaskInvocationByChildSessionId,
  getTaskInvocationById,
  getUnfinishedTaskInvocationsForParent,
  holdsTaskInvocationProcessLease,
  isResumableTaskInvocationStatus,
  markTaskInvocationProcessObserved,
  projectTaskInvocationCompletionReason,
} from '@/services/task-invocations/taskInvocationStore';
import type {
  DurableTurnEvidence,
  DurableTurnRecoveryRequest,
  DurableTurnRecoveryResult,
  RecoveredTaskInvocationOutcome,
  TaskInvocationRecoveryApplicationResult,
  TaskInvocationState,
  UnavailableDurableTurnOutcome,
} from '@/services/task-invocations/types';
import {
  readSessionFinalTextFromTranscript,
  readSessionTurnFinalTextFromTranscript,
} from '@/utils/sessionStateProgress';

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
  getDelegation: () => Pick<
    DelegationCore,
    'closeSession' | 'interruptSession'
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
  end: typeof endTaskInvocation;
  getUnfinishedInvocations: typeof getUnfinishedTaskInvocationsForParent;
  markProcessObserved: typeof markTaskInvocationProcessObserved;
  getInvocationById: typeof getTaskInvocationById;
  getLatestInvocationForChild: typeof getTaskInvocationByChildSessionId;
  applyRecoveredOutcome: typeof applyRecoveredTaskInvocationOutcome;
  resolveTranscriptPath: (sessionId: string) => string | null;
  /** Active process membership of the local daemon. */
  listLocalOpenedSessionIds: () => Promise<string[]>;
  /** Pid of the local daemon whose membership `listLocalOpenedSessionIds` reports. */
  getReachedDaemonPid: () => number | undefined;
  /** Pid of this process when it is the daemon supplying local membership. */
  getOwnDaemonPid: () => number | undefined;
  isProcessAlive: (pid: number) => boolean;
}

function buildDefaultDeps(): TaskInvocationOutcomeServiceDeps {
  return {
    getDelegation: () => new DelegationCore(),
    readLocalOutcome: (sessionId, turnId) =>
      getSessionService().readAgentTurnOutcome({ sessionId, turnId }),
    readFinalTextFromTranscript: readSessionFinalTextFromTranscript,
    readTurnFinalTextFromTranscript: readSessionTurnFinalTextFromTranscript,
    end: endTaskInvocation,
    getUnfinishedInvocations: getUnfinishedTaskInvocationsForParent,
    markProcessObserved: markTaskInvocationProcessObserved,
    getInvocationById: getTaskInvocationById,
    getLatestInvocationForChild: getTaskInvocationByChildSessionId,
    applyRecoveredOutcome: applyRecoveredTaskInvocationOutcome,
    resolveTranscriptPath: (sessionId) =>
      getSessionService().getSessionTranscriptPath(sessionId),
    listLocalOpenedSessionIds: () =>
      getTuiDaemonAdapter().listOpenedSessionIds(),
    getReachedDaemonPid: () => getTuiDaemonAdapter().getHostingDaemonPid(),
    getOwnDaemonPid: () => toHostVisiblePid(process.pid),
    isProcessAlive,
  };
}

/**
 * Owns durable Task turn recovery for child sessions on this machine.
 * Callers decide how to present or deliver the recovered result; this service
 * centralizes exact-outcome lookup, ledger reconciliation, output extraction,
 * and lifecycle cleanup.
 */
export class TaskInvocationOutcomeService {
  private readonly deps: TaskInvocationOutcomeServiceDeps;

  constructor(deps: Partial<TaskInvocationOutcomeServiceDeps> = {}) {
    this.deps = { ...buildDefaultDeps(), ...deps };
  }

  private async getActiveSessionIds(): Promise<
    ReadonlySet<string> | undefined
  > {
    try {
      return new Set(await this.deps.listLocalOpenedSessionIds());
    } catch (error) {
      logWarn('[Agent] Task process membership lookup failed', {
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Classify the membership a child is missing from. Every local host shares
   * the ledger but runs its own daemon, so only the daemon that hosted the
   * child, or that daemon's death, speaks for it.
   */
  private classifyHostMembership(
    invocation: TaskInvocationState,
    membershipDaemonPid: number | undefined
  ): TaskHostMembership {
    const { hostPid } = invocation;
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
   * itself through the client adapter.
   */
  async reconcileStaleInvocations(
    parentSessionId: string,
    now?: number,
    options?: { localActiveSessionIds?: ReadonlySet<string> }
  ): Promise<void> {
    const invocations = this.deps.getUnfinishedInvocations(parentSessionId);
    if (invocations.length === 0) {
      return;
    }
    const localActiveSessionIds = options?.localActiveSessionIds;
    const activeSessionIds =
      localActiveSessionIds ?? (await this.getActiveSessionIds());
    if (!activeSessionIds) {
      return;
    }
    const membershipDaemonPid = localActiveSessionIds
      ? this.deps.getOwnDaemonPid()
      : this.deps.getReachedDaemonPid();
    const observedAt = now ?? Date.now();

    for (const invocation of invocations) {
      if (activeSessionIds.has(invocation.childSessionId)) {
        await this.deps.markProcessObserved(
          invocation.taskInvocationId,
          observedAt
        );
        continue;
      }
      const hostMembership = this.classifyHostMembership(
        invocation,
        membershipDaemonPid
      );
      if (hostMembership === TaskHostMembership.ForeignHostAlive) {
        continue;
      }
      const leaseExpired = !holdsTaskInvocationProcessLease(
        invocation,
        observedAt
      );
      const authoritativeAbsence =
        invocation.status === TaskInvocationStatus.Running &&
        hostMembership === TaskHostMembership.Authoritative;
      if (!authoritativeAbsence && !leaseExpired) {
        continue;
      }
      const reconciled = await this.deps.end({
        taskInvocationId: invocation.taskInvocationId,
        completion: { reason: AgentTurnCompletionReason.ProcessExit },
        // Membership and the ledger snapshot can both age while awaiting
        // the daemon or the store lock. A newer liveness write wins; prompt
        // acceptance, the only writer of Running and hostPid, renews it too.
        shouldEnd: (current) =>
          (current.processObservedAt ?? current.updatedAt) ===
          (invocation.processObservedAt ?? invocation.updatedAt),
      });
      if (reconciled?.reason === AgentTurnCompletionReason.ProcessExit) {
        logInfo('[Agent] Settled stale task invocation', {
          sessionId: parentSessionId,
          taskId: invocation.taskInvocationId,
          pid: invocation.hostPid,
          reason: authoritativeAbsence ? 'absent_from_host' : 'lease_expired',
        });
      }
    }
  }

  /**
   * Settle a child turn when its completion notification never arrived. An
   * exact durable outcome settles the turn; unknown state remains
   * recoverable. Reports the ending the row stands on after the write, not
   * the receipt.
   */
  async reconcileOwedTurn(
    invocation: TaskInvocationState
  ): Promise<AgentTurnCompletionReason | undefined> {
    if (!invocation.promptMessageId) {
      return undefined;
    }
    const recovered = await this.recover({
      invocation,
      readFinalOutput: false,
    });
    return recovered.outcome ||
      !isResumableTaskInvocationStatus(invocation.status)
      ? recovered.completionReason
      : undefined;
  }

  async recover({
    invocation,
    requiresStructuredOutcome = false,
    readFinalOutput = true,
    reconcile = true,
    reportTurn,
  }: {
    invocation: TaskInvocationState;
    requiresStructuredOutcome?: boolean;
    readFinalOutput?: boolean;
    reconcile?: boolean;
    /** The turn whose report is read; outcome and reason stay the row's. */
    reportTurn?: { childSessionId: string; promptMessageId: string };
  }): Promise<RecoveredTaskInvocationOutcome> {
    const { promptMessageId } = invocation;
    let outcome: AgentTurnOutcomeEvent | null = null;
    const canUsePersistedOutcome =
      !requiresStructuredOutcome &&
      !isResumableTaskInvocationStatus(invocation.status) &&
      invocation.completionReason !== undefined &&
      !(
        invocation.completionReason === AgentTurnCompletionReason.ProcessExit &&
        invocation.daemonReapedAt !== undefined
      );

    if (promptMessageId && !canUsePersistedOutcome) {
      outcome = await this.deps.readLocalOutcome(
        invocation.childSessionId,
        promptMessageId
      );
    }

    // Report the ending the row stands on: an earlier, stronger ending can
    // keep it over this receipt.
    const settled =
      outcome && reconcile
        ? await this.deps.end({
            taskInvocationId: invocation.taskInvocationId,
            completion: { reason: outcome.reason },
          })
        : undefined;

    let finalOutput = '';
    if (readFinalOutput) {
      const report = reportTurn ?? invocation;
      finalOutput = report.promptMessageId
        ? await this.deps.readTurnFinalTextFromTranscript(
            report.childSessionId,
            report.promptMessageId
          )
        : await this.deps.readFinalTextFromTranscript(report.childSessionId);
    }

    const completionReason =
      settled?.reason ?? outcome?.reason ?? invocation.completionReason;
    return {
      outcome,
      completionReason,
      // The ledger row is the stop reason's one durable home; it explains
      // only the reason it was recorded with.
      stopReason: settled
        ? settled.stopReason
        : invocation.completionReason === completionReason
          ? invocation.stopReason
          : undefined,
      finalOutput,
    };
  }

  /**
   * Recover one exact child turn's durable report and reconcile it onto the
   * selected Task generation, without ever running the child again.
   *
   * The operation is deliberately in two halves. Evidence acquisition reads
   * only the child's transcript. Application then re-derives the generation and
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

    const evidence = await this.readLocalTurnEvidence(request, lifetime);
    if (evidence.status === 'unavailable') {
      return evidence;
    }

    return await this.applyDurableTurnEvidence(request, evidence, lifetime);
  }

  /**
   * Build the one lifetime that bounds this operation and the signal every
   * layer below it receives.
   *
   * The deadline is enforced here rather than delegated to the caller:
   * `request.signal` is optional, so a caller that supplies only an absolute
   * deadline must still be released at it even while a read or a lock wait
   * is in flight. Linking the deadline into one derived signal, rather than
   * only racing the work against it, also stops those steps instead of
   * leaving them running behind a released caller.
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
      invocation.promptMessageId !== request.promptMessageId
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
   * Commit recovered evidence under the store's generation fence.
   *
   * The report is not copied into the ledger: the child's transcript already
   * holds it, and duplicating it would create a second source of truth to
   * keep in sync.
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
        completion: { reason: evidence.outcome.reason },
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
        return {
          status: 'recovered',
          completionReason: applied.standing.ending.reason,
          outcome: evidence.outcome,
          finalOutput: evidence.finalOutput,
          invocation: applied.standing.invocation,
        };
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
        return assertNever(applied);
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
    const base = {
      type: receipt.type,
      turnId: receipt.turnId,
      reason,
      ...(reason === AgentTurnCompletionReason.ModelUsageExhausted &&
        receipt.usageLimit !== undefined && { usageLimit: receipt.usageLimit }),
    };
    switch (receipt.resultKind) {
      case 'structured':
        return {
          ...base,
          resultKind: AgentTurnResultKind.Structured,
          result: receipt.result,
          schemaFingerprint: receipt.schemaFingerprint,
        };
      case 'text':
        return {
          ...base,
          resultKind: AgentTurnResultKind.Text,
        };
      case 'null':
        return {
          ...base,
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
   * that keeps its own class: absent evidence and an I/O failure are
   * different answers, and neither means the task is unknown or the child is
   * dead. This is the single exit for ledger and transcript failures alike,
   * which is what lets the method promise that every failure mode answers
   * unavailable.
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
    if (error instanceof SessionTranscriptDeadlineError) {
      return this.unavailable(
        TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded,
        error
      );
    }
    if (error instanceof SessionPathReadError) {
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

  /** Close a Task child on its daemon. */
  async closeSession(invocation: TaskInvocationState): Promise<void> {
    await this.deps.getDelegation().closeSession(invocation.childSessionId);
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
              deadlineAtMs: Date.now() + 5_000,
            })
          : undefined;
        return (
          isStillLatest() &&
          (recovered?.status === 'recovered'
            ? recovered.completionReason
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
    const delegation = this.deps.getDelegation();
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
      const settled = await this.deps.end({
        taskInvocationId: invocation.taskInvocationId,
        completion: { reason: AgentTurnCompletionReason.Cancelled },
      });
      return settled?.reason === AgentTurnCompletionReason.Cancelled;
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
