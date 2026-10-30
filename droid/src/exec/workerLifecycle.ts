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
