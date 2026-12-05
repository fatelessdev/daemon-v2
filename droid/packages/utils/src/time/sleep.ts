/**
 * Resolves after `ms`, or as soon as `signal` aborts, whichever comes first.
 * The abort listener is removed on both paths: a waiter can poll many times
 * against one long-lived signal, and a leaked listener per poll grows unbounded.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
