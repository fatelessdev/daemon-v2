import { STEP_SLICE_MS } from './constants';

import type { WorkSteps } from './types';

/** Runs work steps to their end without pausing. */
export function runSteps<T>(steps: WorkSteps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * Runs work steps, letting the event loop run each time the steps since the
 * last pause have taken `STEP_SLICE_MS`, so a large session does not hold
 * the loop for its whole conversion.
 */
export async function runStepsYielding<T>(steps: WorkSteps<T>): Promise<T> {
  let sliceStart = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - sliceStart >= STEP_SLICE_MS) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      sliceStart = performance.now();
    }
  }
}
