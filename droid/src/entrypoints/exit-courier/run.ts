import { logWarn } from '@factory/logging';

import { EXIT_COURIER_RUN_MS } from '@/services/exitCourier/constants';
import { ExitCourierPhase } from '@/services/exitCourier/enums';
import { deliverExitSpools } from '@/services/exitCourier/ExitCourier';
import { exitWithCode } from '@/utils/exitWithCode';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

/**
 * Delivery past its own deadline is stuck on something no retry fixes. Well
 * inside the claim lease, so no other courier takes these spools over while
 * this one still runs.
 */
const HARD_STOP_GRACE_MS = 5_000;

export async function run(): Promise<void> {
  const startedAtMs = Date.now();
  let phase = ExitCourierPhase.Delivery;
  const { exitSignal } = getShutdownCoordinator();
  const hardStop = setTimeout(() => {
    // An exit under way may be past its one log flush, so the line could go
    // unwritten, and requesting exit 1 would only turn that exit's 0 into 1.
    if (exitSignal.aborted) return;
    // Nothing reads a detached courier's exit code: this line is the only
    // thing that tells a hard stop from a crash.
    logWarn(
      '[ExitCourier] Still running at its hard stop; exiting with code 1',
      {
        durationMs: Date.now() - startedAtMs,
        phase,
      }
    );
    void exitWithCode(1);
  }, EXIT_COURIER_RUN_MS + HARD_STOP_GRACE_MS);
  hardStop.unref();
  await deliverExitSpools(Date.now() + EXIT_COURIER_RUN_MS);
  phase = ExitCourierPhase.AfterDelivery;
}
