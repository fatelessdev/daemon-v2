import { EXIT_COURIER_RUN_MS } from '@/services/exitCourier/constants';
import { deliverExitSpools } from '@/services/exitCourier/ExitCourier';
import { exitWithCode } from '@/utils/exitWithCode';

/**
 * Delivery past its own deadline is stuck on something no retry fixes. Well
 * inside the claim lease, so no other courier takes these spools over while
 * this one still runs.
 */
const HARD_STOP_GRACE_MS = 5_000;

export async function run(): Promise<void> {
  const hardStop = setTimeout(() => {
    void exitWithCode(1);
  }, EXIT_COURIER_RUN_MS + HARD_STOP_GRACE_MS);
  hardStop.unref();
  await deliverExitSpools(Date.now() + EXIT_COURIER_RUN_MS);
}
