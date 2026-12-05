import { logException, logInfo } from '@factory/logging';
import { sleep } from '@factory/utils/time';

import type {
  ForegroundStopCause,
  PublicationHold,
  PublicationHolder,
  LifecycleLiveRun,
  LifecycleRunIdentity,
  LifecycleRunState,
  RunLifecycleCoreOptions,
  TerminalAdmission,
  WaitForLifecycleRunParams,
} from '@/repl/lifecycle/types';
import { captureAgentLiveness } from '@/runtime/agent/AgentRuntimeScope';

import type { InterruptReason } from '@factory/droid-sdk-core/protocol/droid';

type LifecycleCancellation = 'interrupt' | 'kill';

const CANCELLATION_SETTLE_MS = 10_000;
const CANCELLATION_POLL_MS = 50;

function lifecycleKey(identity: LifecycleRunIdentity): string {
  return `${identity.parentSessionId}\0${identity.runId}`;
}

/**
 * The turns the session holds for the deliveries of one run: each one an
 * attempt delivers under once the session's host queued it or its delivery
 * returned.
 */
function heldTurnIds(admissions: ReadonlySet<TerminalAdmission>): string[] {
  return [...admissions].flatMap(({ attempt }) =>
    attempt && (attempt.returned || attempt.delivery.admitted)
      ? [attempt.turnId]
      : []
  );
}

/**
 * Generic live ownership, waiting, recovery, cancellation fencing, and
 * terminal publication for one durable run family.
 *
 * Durable publication ownership is deliberately not stored here. An
 * in-memory publication hold keeps automatic turns off a run while something
 * other than this core publishes it, such as an outer tool call observing
 * the run or a notice that has yet to name it. Transcript and stable-turn
 * evidence decide whether a terminal result is still owed after that hold is
 * released or a process restarts.
 */
export class RunLifecycleCore<
  TState extends LifecycleRunState,
  TLive extends LifecycleLiveRun,
  TWaitResult,
> {
  private readonly liveRuns = new Map<string, TLive>();

  /**
   * The live runs whose terminal state has reached {@link notify}. Each stays
   * registered while its evaluation cleans up, which can take as long as its
   * worker takes to exit, and the session is owed nothing for that.
   */
  private readonly notifiedLive = new WeakSet<TLive>();

  private readonly publicationHolds = new Map<string, Set<PublicationHolder>>();

  /**
   * The owed spans open for each run (see owe). One run can ride several at
   * once: a session load notifies a run whose earlier delivery is still
   * running, and the second joins the first's delivery.
   */
  private readonly owedDeliveries = new Map<
    string,
    { run: LifecycleRunIdentity; admissions: Set<TerminalAdmission> }
  >();

  private readonly options: RunLifecycleCoreOptions<TState, TLive, TWaitResult>;

  constructor(options: RunLifecycleCoreOptions<TState, TLive, TWaitResult>) {
    this.options = options;
  }

  getLive(identity: LifecycleRunIdentity): TLive | undefined {
    return this.liveRuns.get(lifecycleKey(identity));
  }

  hasLive(identity: LifecycleRunIdentity): boolean {
    return this.liveRuns.has(lifecycleKey(identity));
  }

  registerLive(live: TLive): void {
    this.liveRuns.set(lifecycleKey(live), live);
  }

  deleteLive(live: TLive): void {
    const key = lifecycleKey(live);
    if (this.liveRuns.get(key) === live) this.liveRuns.delete(key);
  }

  liveSnapshot(): TLive[] {
    return [...this.liveRuns.values()];
  }

  /**
   * How many of the session's runs it is still owed: each one evaluating
   * here, until its terminal state is notified ({@link notify}), or whose
   * terminal delivery is in flight, while an automatic turn may still carry
   * it (`admitsTurn`). A delivery stops owing its run once `releases` accepts
   * a turn the session holds for it; `releases` is asked once per turn, since
   * a batch's runs share one. A run in both states counts once.
   */
  countOwedRuns(
    parentSessionId: string,
    releases: (turnId: string) => boolean
  ): number {
    const owed = new Map<string, LifecycleRunIdentity>();
    for (const [key, live] of this.liveRuns) {
      if (this.notifiedLive.has(live)) continue;
      if (live.parentSessionId === parentSessionId) owed.set(key, live);
    }
    const answers = new Map<string, boolean>();
    const released = (turnId: string): boolean => {
      const answer = answers.get(turnId) ?? releases(turnId);
      answers.set(turnId, answer);
      return answer;
    };
    for (const [key, delivery] of this.owedDeliveries) {
      if (
        delivery.run.parentSessionId === parentSessionId &&
        !heldTurnIds(delivery.admissions).some(released)
      ) {
        owed.set(key, delivery.run);
      }
    }
    return [...owed.values()].filter((run) => this.options.admitsTurn(run))
      .length;
  }

  /**
   * The turns the session holds that deliver its runs' terminal results,
   * each from the moment its host queues it or its delivery returns, until
   * its span ends or the attempt fails. These are the turns
   * {@link countOwedRuns} asks `releases` about.
   */
  heldCompletionTurnIds(parentSessionId: string): string[] {
    return [
      ...new Set(
        [...this.owedDeliveries.values()].flatMap((owed) =>
          owed.run.parentSessionId === parentSessionId
            ? heldTurnIds(owed.admissions)
            : []
        )
      ),
    ];
  }

  /** Whether the session holds such a turn ({@link heldCompletionTurnIds}). */
  completionQueued(parentSessionId: string): boolean {
    return this.heldCompletionTurnIds(parentSessionId).length > 0;
  }

  /**
   * Count `runs` as owed ({@link countOwedRuns}) while `span` runs: from this
   * call, before its first await, until `span` settles or a reader of the
   * count releases them. `span` keeps `admission.attempt` on its current
   * attempt.
   */
  async owe<TResult>(
    runs: readonly LifecycleRunIdentity[],
    span: (admission: TerminalAdmission) => Promise<TResult>
  ): Promise<TResult> {
    const admission: TerminalAdmission = { attempt: undefined };
    const keys = runs.map((run) => {
      const key = lifecycleKey(run);
      const owed = this.owedDeliveries.get(key) ?? {
        run: { parentSessionId: run.parentSessionId, runId: run.runId },
        admissions: new Set<TerminalAdmission>(),
      };
      owed.admissions.add(admission);
      this.owedDeliveries.set(key, owed);
      return key;
    });
    try {
      return await span(admission);
    } finally {
      for (const key of keys) {
        const owed = this.owedDeliveries.get(key);
        owed?.admissions.delete(admission);
        if (owed?.admissions.size === 0) this.owedDeliveries.delete(key);
      }
    }
  }

  /**
   * Run one terminal delivery carrying `runs` as an owed span ({@link owe}),
   * then the publication hooks of each state `deliver` returns as delivered,
   * in order. The hooks run after the span, so a delivered run owes nothing
   * while it is released, and a hook that fails rejects the call.
   */
  async deliverOwed(
    runs: readonly LifecycleRunIdentity[],
    deliver: (admission: TerminalAdmission) => Promise<readonly TState[]>
  ): Promise<void> {
    for (const state of await this.owe(runs, deliver)) {
      await this.terminalPublished(state);
    }
  }

  /**
   * Hold automatic delivery while something other than this core publishes a
   * run. An outer tool call observing the run in the foreground also passes
   * `onForegroundStop` to take the declines and hook stops of its nested calls.
   */
  acquirePublicationHold(
    identity: LifecycleRunIdentity,
    onForegroundStop?: (cause: ForegroundStopCause) => void
  ): PublicationHold {
    const key = lifecycleKey(identity);
    const holder: PublicationHolder = { onForegroundStop };
    const holders = this.publicationHolds.get(key) ?? new Set();
    holders.add(holder);
    this.publicationHolds.set(key, holders);
    return {
      release: () => {
        holder.onForegroundStop = undefined;
        holders.delete(holder);
        if (holders.size === 0 && this.publicationHolds.get(key) === holders) {
          this.publicationHolds.delete(key);
        }
      },
      stopForegroundRouting: () => {
        holder.onForegroundStop = undefined;
      },
    };
  }

  /**
   * A declined nested prompt or hook stop (`continue: false`) ends the turn
   * like a direct one, but only for outer calls observing the run in the
   * foreground right now. A run the model already released as running keeps
   * going.
   */
  endForegroundTurn(
    identity: LifecycleRunIdentity,
    cause: ForegroundStopCause
  ): void {
    const holders = this.publicationHolds.get(lifecycleKey(identity));
    for (const holder of [...(holders ?? [])]) {
      holder.onForegroundStop?.(cause);
    }
  }

  hasPublicationHold(identity: LifecycleRunIdentity): boolean {
    return this.publicationHolds.has(lifecycleKey(identity));
  }

  async terminalPublished(state: TState): Promise<void> {
    await this.options.onTerminalPublished?.(state);
  }

  async beginCancellation(
    identity: LifecycleRunIdentity,
    cancellation: LifecycleCancellation,
    interruptReason?: InterruptReason
  ): Promise<TState> {
    return await this.options.mutateState(identity, (current) => {
      if (!this.options.isActive(current)) {
        return current;
      }
      return this.options.fenceState(current, cancellation, interruptReason);
    });
  }

  /**
   * Wait for the holder of a fenced run to end it, and end it here once the
   * holder is gone. Past the deadline the fence still stands, so the run is
   * returned active and its holder or the next reconcile ends it.
   */
  async joinCancellation(identity: LifecycleRunIdentity): Promise<TState> {
    const deadline = Date.now() + CANCELLATION_SETTLE_MS;
    let state = await this.reconcileOne(identity);
    while (this.options.isActive(state) && Date.now() < deadline) {
      await sleep(CANCELLATION_POLL_MS);
      state = await this.reconcileOne(identity);
    }
    return state;
  }

  async wait(params: WaitForLifecycleRunParams): Promise<TWaitResult> {
    const deadline =
      params.timeoutMs === undefined ? Infinity : Date.now() + params.timeoutMs;
    while (true) {
      const current = await this.reconcileOne(params.identity);
      const live = this.getLive(params.identity);
      const snapshot = this.options.projectWaitResult(current, live);
      if (!this.options.isActive(current)) return snapshot;

      const remaining = deadline - Date.now();
      if (remaining <= 0 || params.isReleased?.()) return snapshot;
      const pollMs = Math.min(100, remaining);
      if (live) {
        await Promise.race([live.promise.catch(() => {}), sleep(pollMs)]);
      } else {
        await sleep(pollMs);
      }
    }
  }

  /**
   * Attempt a derived, stable-ID terminal publication when nothing holds it.
   * The run is owed ({@link deliverOwed}) from this call, before its first
   * await, and the promise settles once that delivery and its publication
   * hooks have. From this call a live run stops counting as evaluating
   * ({@link countOwedRuns}), held or not: a holder publishes the run itself.
   * It never rejects.
   */
  async notify(state: TState): Promise<void> {
    const deliveryId = this.options.terminalDeliveryId(state);
    if (!deliveryId) return;
    const live = this.getLive(state);
    if (live) this.notifiedLive.add(live);
    if (this.publicationHolds.has(lifecycleKey(state))) return;
    await this.deliverIfOwed(state).catch((error: unknown) => {
      logException(error, '[Lifecycle] Failed to publish terminal result', {
        runId: state.runId,
      });
    });
  }

  private async reconcileOne(identity: LifecycleRunIdentity): Promise<TState> {
    const state = this.options.readState(identity);
    if (!state) throw this.options.missingRunError(identity);
    if (!this.options.isActive(state) || this.hasLive(identity)) return state;
    return await this.options.reconcileAbandoned(state);
  }

  private async deliverIfOwed(state: TState): Promise<void> {
    const ownerAlive = captureAgentLiveness();
    await this.deliverOwed([state], async (admission) => {
      try {
        if (!(await this.isPublished(state))) {
          await this.options.deliverTerminal(state, admission);
        }
      } catch (error) {
        if (ownerAlive()) throw error;
        // An agent that ends mid-delivery leaves the result owed to the parent
        // session's recovery, exactly as a process exit would.
        logInfo('[Lifecycle] Left terminal result owed after its agent ended', {
          runId: state.runId,
          reason: 'owner-ended',
          cause: error,
        });
        return [];
      }
      return [state];
    });
  }

  /**
   * Run the publication hooks for a terminal run whose result is already on
   * record, delivering nothing. Returns false when the run is still owed a
   * delivery or an outer call holds it.
   */
  async releaseIfPublished(state: TState): Promise<boolean> {
    if (!(await this.isPublished(state))) return false;
    await this.terminalPublished(state);
    return true;
  }

  private async isPublished(state: TState): Promise<boolean> {
    return (
      !this.publicationHolds.has(lifecycleKey(state)) &&
      (await this.options.isTerminalPublished(state))
    );
  }
}
