import { MetaError } from '@factory/logging';

import type { BootstrapTimeoutOptions } from '@/utils/types';

/**
 * Run a bootstrap step with a timeout and optional fallback.
 *
 * Shared by both `daemon.ts` (daemon command handler) and `index.ts`
 * (shared CLI bootstrap) to avoid duplicating timeout + progress logic.
 *
 * The step receives a signal that aborts at the deadline. The race below
 * settles the caller either way; the signal lets a step made of many
 * independent units (one per MCP server, say) stop starting new units once
 * its result can no longer be delivered, instead of running them to
 * completion unobserved.
 */
export async function withBootstrapTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  opts: BootstrapTimeoutOptions
): Promise<T> {
  const { stepName, timeoutMs, onProgress } = opts;
  const hasFallback = 'fallback' in opts;

  onProgress?.(`${stepName} starting`);
  const startMs = Date.now();
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      fn(deadline.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new MetaError(`${stepName} timed out`, {
            timeout: timeoutMs,
          });
          deadline.abort(error);
          reject(error);
        }, timeoutMs);
      }),
    ]);
    onProgress?.(`${stepName} completed (${Date.now() - startMs}ms)`);
    return result;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    onProgress?.(`${stepName} failed after ${Date.now() - startMs}ms: ${msg}`);
    if (hasFallback) return opts.fallback as T;
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
