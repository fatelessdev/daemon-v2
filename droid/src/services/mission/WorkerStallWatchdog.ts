/**
 * Detects a mission worker that never produced any signal after its
 * start/resume message. The start/resume ack only means the message was
 * queued by the child, so total silence past the window means the turn never
 * actually started (e.g. a child left wedged by laptop sleep). Any
 * notification permanently disarms the watchdog, so a long silent tool
 * cannot trip it mid-turn.
 */
export class WorkerStallWatchdog {
  private startAt: number;

  private disarmed = false;

  private tripped = false;

  constructor(
    private readonly timeoutMs: number,
    now: number = Date.now()
  ) {
    this.startAt = now;
  }

  /** Restarts the silence window, e.g. after the start/resume message is sent. */
  restart(now: number = Date.now()): void {
    this.startAt = now;
  }

  /** Permanently disarms the watchdog; call on any signal from the worker. */
  disarm(): void {
    this.disarmed = true;
  }

  /**
   * Returns true exactly once, when the worker has stayed silent past the
   * timeout. Subsequent calls return false so the failure is handled once.
   */
  tripIfSilent(now: number = Date.now()): boolean {
    if (this.disarmed || this.tripped || now - this.startAt < this.timeoutMs) {
      return false;
    }
    this.tripped = true;
    return true;
  }

  /**
   * Milliseconds until the stall deadline, or null when the watchdog can no
   * longer trip (disarmed or already tripped) and needs no wake-up.
   */
  msUntilDeadline(now: number = Date.now()): number | null {
    if (this.disarmed || this.tripped) {
      return null;
    }
    return Math.max(0, this.startAt + this.timeoutMs - now);
  }
}
