import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { withTimeout } from '@factory/utils/function/timeout';

import { fetchBackend } from '@/api/fetchBackend';
import { getRuntimeAuthConfig } from '@/environment';
import {
  DROIDS_VIEW_OFFLINE_AFTER_FAILURES,
  DROIDS_VIEW_REACHABILITY_CHECK_MS,
  DROIDS_VIEW_REACHABILITY_TIMEOUT_MS,
} from '@/services/droids-view/constants';
import { createChangeSignal } from '@/utils/changeSignal';

function canCheckBackend(): boolean {
  const config = getRuntimeAuthConfig();
  return !config.airgapEnabled && !getCustomerPremOrigin(config);
}

/** Asks the regional backend's `/api/health` whether it is up. Any answer counts. */
async function checkBackend(signal: AbortSignal): Promise<void> {
  const response = await fetchBackend('/api/health', { signal });
  await response.body?.cancel();
}

/**
 * Whether Factory's backend answers, for the Droids view's offline line.
 * While held, its `/api/health` is checked every few seconds; it reads as
 * offline after a few failed checks in a row, and the next answer clears it.
 * Airgap and customer deployments have no regional backend to ask, so there
 * it never reads as offline.
 */
export class BackendReachability {
  private readonly changes = createChangeSignal('BackendReachability');

  private holds = 0;

  private failures = 0;

  private timer: ReturnType<typeof setInterval> | undefined;

  /** The check in flight; a release forgets it, so its answer is dropped. */
  private inFlight: AbortController | undefined;

  readonly subscribe = this.changes.subscribe;

  /** A `useSyncExternalStore` snapshot. */
  readonly isOffline = (): boolean =>
    this.failures >= DROIDS_VIEW_OFFLINE_AFTER_FAILURES;

  /** Checks the backend now and every few seconds until the returned release. */
  hold(): () => void {
    this.holds += 1;
    if (this.holds === 1 && canCheckBackend()) {
      this.timer = setInterval(() => {
        void this.check();
      }, DROIDS_VIEW_REACHABILITY_CHECK_MS);
      this.timer.unref?.();
      void this.check();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.holds > 0) return;
      clearInterval(this.timer);
      this.timer = undefined;
      this.inFlight?.abort();
      this.inFlight = undefined;
      this.setFailures(0);
    };
  }

  private async check(): Promise<void> {
    // A check still waiting answers for this tick too.
    if (this.inFlight) return;
    const inFlight = new AbortController();
    this.inFlight = inFlight;
    let reached: boolean;
    try {
      await withTimeout(
        checkBackend(inFlight.signal),
        DROIDS_VIEW_REACHABILITY_TIMEOUT_MS
      );
      reached = true;
    } catch {
      reached = false;
    }
    inFlight.abort();
    if (this.inFlight !== inFlight) return;
    this.inFlight = undefined;
    this.setFailures(reached ? 0 : this.failures + 1);
  }

  private setFailures(failures: number): void {
    const wasOffline = this.isOffline();
    this.failures = failures;
    if (this.isOffline() !== wasOffline) this.changes.notify();
  }
}

let reachability: BackendReachability | undefined;

export function getBackendReachability(): BackendReachability {
  reachability ??= new BackendReachability();
  return reachability;
}
