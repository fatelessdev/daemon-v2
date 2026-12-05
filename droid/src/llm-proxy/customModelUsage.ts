import { logWarn } from '@factory/logging';
import { isTimeoutError, withTimeout } from '@factory/utils/function';

import { CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS } from '@/utils/constants';

// The shutdown coordinator flushes through this module, and most of the CLI
// imports the coordinator: an import here of anything but constants closes
// an import cycle.

/**
 * The custom model usage still on its way to the backend, with the session
 * it belongs to: each report in flight, and each send to a custom model's own
 * endpoint, which makes a report as each of its attempts ends.
 */
const usageInFlight = new Map<Promise<unknown>, string | undefined>();

/**
 * Has {@link flushCustomModelUsage} wait for `work`, which it returns: a
 * usage report, or a send to a custom model's own endpoint.
 */
export function trackCustomModelUsage<T>(
  work: Promise<T>,
  sessionId: string | undefined
): Promise<T> {
  const settle = (): void => {
    usageInFlight.delete(work);
  };
  usageInFlight.set(work, sessionId);
  work.then(settle, settle);
  return work;
}

/**
 * Waits for the usage in flight, and for what joins it while it waits, for
 * at most {@link CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS}: a backend that does
 * not answer, or a send that nothing stopped, must not hold an exit or a
 * session's close. A process's exit waits for all of it. A session's close
 * waits for `sessionId`'s alone: the process it closes in can host other
 * sessions, whose usage is not its to wait for.
 */
export async function flushCustomModelUsage(sessionId?: string): Promise<void> {
  const inFlight = (): Promise<unknown>[] =>
    [...usageInFlight].flatMap(([work, owner]) =>
      sessionId === undefined || owner === sessionId ? [work] : []
    );
  const drained = (async () => {
    for (let work = inFlight(); work.length > 0; work = inFlight()) {
      await Promise.allSettled(work);
    }
  })();
  try {
    await withTimeout(drained, CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS);
  } catch (error) {
    if (!isTimeoutError(error)) throw error;
    logWarn('[LLM] Custom model usage was still in flight', {
      timeout: CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS,
      count: inFlight().length,
    });
  }
}
