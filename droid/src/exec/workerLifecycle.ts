import {
  DroidServerMethod,
  type ClientRequest,
} from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';

import { WorkerShutdownMode } from '@/exec/enums';

/**
 * Coordinates request ownership and monotonic shutdown escalation for a
 * streaming JSON-RPC worker.
 *
 * Use this controller when graceful teardown may later be upgraded because
 * the worker's owning process disappeared.
 */
export class WorkerLifecycle {
  /** Requests the worker has read and not finished, by identity. */
  private readonly openRequests = new Set<ClientRequest>();

  /**
   * Of those, the ones not yet marked answered. Only the answers `answer` is
   * called for mark one: a close's, and the error of a request that failed.
   */
  private readonly unansweredRequests = new Set<ClientRequest>();

  private activeRequestTask: Promise<void> | undefined;

  private shutdownTask: Promise<void> | undefined;

  private hasShutdownStarted = false;

  private shouldInterruptActiveRequest = false;

  private readonly ownerLossController = new AbortController();

  get isShuttingDown(): boolean {
    return this.hasShutdownStarted;
  }

  get mustInterruptActiveRequest(): boolean {
    return this.shouldInterruptActiveRequest;
  }

  /** Aborts once the owning process is gone and no response can be read. */
  get ownerLossSignal(): AbortSignal {
    return this.ownerLossController.signal;
  }

  get hasOpenRequests(): boolean {
    return this.openRequests.size > 0;
  }

  /**
   * Whether an unload the worker agreed to has not been answered: it is
   * closing its session.
   */
  get isUnloading(): boolean {
    for (const request of this.unansweredRequests) {
      if (request.method === DroidServerMethod.UNLOAD_SESSION) return true;
    }
    return false;
  }

  open(request: ClientRequest): void {
    this.openRequests.add(request);
    this.unansweredRequests.add(request);
  }

  /**
   * Record that a request's answer is being written. Called before the
   * write, so whoever reads the answer finds the state it implies. The
   * request stays open until `settle`: its handler may still be running.
   */
  answer(request: ClientRequest): void {
    this.unansweredRequests.delete(request);
  }

  settle(request: ClientRequest): void {
    this.openRequests.delete(request);
    this.unansweredRequests.delete(request);
  }

  setActiveRequest(task: Promise<void>): void {
    this.activeRequestTask = task;
  }

  clearActiveRequest(task: Promise<void>): void {
    if (this.activeRequestTask === task) {
      this.activeRequestTask = undefined;
    }
  }

  getActiveRequest(): Promise<void> | undefined {
    return this.activeRequestTask;
  }

  requestShutdown(
    mode: WorkerShutdownMode,
    performShutdown: () => Promise<void>
  ): Promise<void> {
    if (mode === WorkerShutdownMode.OwnerLoss) {
      this.shouldInterruptActiveRequest = true;
      this.ownerLossController.abort(
        new MetaError('Worker owner disconnected')
      );
    }

    if (!this.hasShutdownStarted) {
      this.hasShutdownStarted = true;
      this.shutdownTask = performShutdown();
    }

    return this.shutdownTask ?? Promise.resolve();
  }
}
