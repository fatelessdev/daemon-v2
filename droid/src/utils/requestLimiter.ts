import type { RequestLimiter } from '@/utils/types';

/**
 * Bounded-concurrency request gate.
 *
 * Used by the prompt-tuning candidate generator (see
 * `generateCandidates.ts`) to cap how many in-flight LLM requests we
 * fan out at once when generating N candidates per scenario. The
 * underlying `sendMessage` engine will await the limiter before each
 * provider call, so the cap covers the entire streaming duration of
 * each turn — not just connect time.
 */
export class PoolRequestLimiter implements RequestLimiter {
  private readonly maxConcurrency: number;

  private active = 0;

  private queue: Array<() => void> = [];

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, Math.floor(maxConcurrency));
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    next?.();
  }
}
