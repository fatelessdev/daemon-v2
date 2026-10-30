import { logException } from '@factory/logging';
import { sleep } from '@factory/utils/time';

import type {
  ForegroundLease,
  ForegroundObserver,
  LifecycleLiveRun,
  LifecycleRunIdentity,
  LifecycleRunState,
  RunLifecycleCoreOptions,
  WaitForLifecycleRunParams,
} from '@/repl/lifecycle/types';

type LifecycleCancellation = 'interrupt' | 'kill';

const CONCURRENT_CANCELLATION_ADMISSION_MS = 250;
const CONCURRENT_CANCELLATION_SETTLE_MS = 10_000;

function lifecycleKey(identity: LifecycleRunIdentity): string {
  return `${identity.parentSessionId}\0${identity.runId}`;
}

/**
 * Generic live ownership, waiting, recovery, cancellation fencing, and
 * terminal publication for one durable run family.
 *
 * Durable publication ownership is deliberately not stored here. A short
 * foreground lease prevents an automatic turn while an outer tool call is
 * observing the run; transcript and stable-turn evidence decide whether a
 * terminal result is still owed after that lease disappears or a process
 * restarts.
 */
export class RunLifecycleCore<
  TState extends LifecycleRunState,
  TLive extends LifecycleLiveRun,
  TWaitResult,
> {
  private readonly liveRuns = new Map<string, TLive>();

  private readonly foregroundLeases = new Map<
    string,
    Set<ForegroundObserver>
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

  /** Hold automatic delivery while one exact outer tool call observes a run. */
  acquireForegroundLease(
    identity: LifecycleRunIdentity,
    onPermissionRejected?: () => void
  ): ForegroundLease {
    const key = lifecycleKey(identity);
    const observer: ForegroundObserver = { onPermissionRejected };
    const observers = this.foregroundLeases.get(key) ?? new Set();
    observers.add(observer);
    this.foregroundLeases.set(key, observers);
    return {
      release: () => {
        observer.onPermissionRejected = undefined;
        observers.delete(observer);
        if (
          observers.size === 0 &&
          this.foregroundLeases.get(key) === observers
        ) {
          this.foregroundLeases.delete(key);
        }
      },
      stopPermissionRejectionRouting: () => {
        observer.onPermissionRejected = undefined;
      },
    };
  }

  /**
   * A rejected nested prompt ends the turn like a rejected direct call, but
   * only for outer calls observing the run in the foreground right now. A run
   * the model already released as running keeps going.
   */
  endForegroundTurnOnPermissionRejection(identity: LifecycleRunIdentity): void {
    const observers = this.foregroundLeases.get(lifecycleKey(identity));
    for (const observer of [...(observers ?? [])]) {
      observer.onPermissionRejected?.();
    }
  }

  hasForegroundLease(identity: LifecycleRunIdentity): boolean {
    return this.foregroundLeases.has(lifecycleKey(identity));
  }

  async terminalPublished(state: TState): Promise<void> {
    await this.options.onTerminalPublished?.(state);
  }

  async beginCancellation(
    identity: LifecycleRunIdentity,
    cancellation: LifecycleCancellation
  ): Promise<TState> {
    return await this.options.mutateState(identity, (current) => {
      if (!this.options.isActive(current)) {
        return current;
      }
      return this.options.fenceState(current, cancellation);
    });
  }

  /** Join only a cancellation whose durable fence is actually observable. */
  async joinConcurrentCancellation(
    identity: LifecycleRunIdentity
  ): Promise<TState | undefined> {
    const admissionDeadline = Date.now() + CONCURRENT_CANCELLATION_ADMISSION_MS;
    let cancellationObserved = false;
    let settleDeadline = admissionDeadline;
    while (Date.now() <= settleDeadline) {
      const state = this.options.readState(identity);
      if (!state || !this.options.isActive(state)) return state;
      if (!this.options.isUnfenced(state)) {
        if (!cancellationObserved) {
          cancellationObserved = true;
          settleDeadline = Date.now() + CONCURRENT_CANCELLATION_SETTLE_MS;
        }
      } else if (Date.now() >= admissionDeadline) {
        return undefined;
      }
      await sleep(10);
    }
    return undefined;
  }

  async wait(params: WaitForLifecycleRunParams): Promise<TWaitResult> {
    const deadline =
      params.timeoutMs === undefined ? Infinity : Date.now() + params.timeoutMs;
    while (true) {
      const current = await this.reconcileOne(params.identity);
      const live = this.getLive(params.identity);
      const snapshot = this.options.projectWaitResult(current, live);
      if (!this.options.isActive(current)) return snapshot;

      if (params.signal?.aborted) return snapshot;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return snapshot;
      const pollMs = Math.min(100, remaining);
      if (live) {
        await Promise.race([live.promise.catch(() => {}), sleep(pollMs)]);
      } else {
        await sleep(pollMs);
      }
    }
  }

  /** Attempt a derived, stable-ID terminal publication when no lease owns it. */
  notify(state: TState): void {
    if (this.foregroundLeases.has(lifecycleKey(state))) return;
    const deliveryId = this.options.terminalDeliveryId(state);
    if (!deliveryId) return;
    void this.deliverIfOwed(state).catch((error) => {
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
    if (await this.releaseIfPublished(state)) return;
    await this.options.deliverTerminal(state);
    await this.terminalPublished(state);
  }

  /**
   * Run the publication hooks for a terminal run whose result is already on
   * record, delivering nothing. Returns false when the run is still owed a
   * delivery or an outer call holds it.
   */
  async releaseIfPublished(state: TState): Promise<boolean> {
    if (this.foregroundLeases.has(lifecycleKey(state))) return false;
    if (!(await this.options.isTerminalPublished(state))) return false;
    await this.terminalPublished(state);
    return true;
  }
}
