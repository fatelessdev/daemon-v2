import { useSyncExternalStore } from 'react';

import { ANIMATION_CLOCK_INTERVAL_MS } from '@/utils/constants';

/**
 * Single canonical clock for every free-running TUI animation and display
 * ticker (spinners, shimmer, elapsed-time text). One shared timer notifies
 * all subscribers in the same macrotask, so React batches every animated
 * component into one render pass per tick instead of interleaving renders
 * from per-component setIntervals: each Ink render rewrites the whole
 * dynamic region (~1.5KB) no matter how little changed, so render count is
 * the byte cost.
 *
 * Frames must be derived from the returned wall-clock timestamp (not from a
 * counter), so apparent animation speed is independent of tick delivery.
 *
 * One-shot transitions with completion semantics (e.g. FullScreenAnimation's
 * fade) and I/O polls are different contracts and do not belong here.
 */
type Listener = () => void;

const listeners = new Set<Listener>();
let timer: ReturnType<typeof setInterval> | undefined;
let lastTickMs = Date.now();

function subscribeToClock(listener: Listener): () => void {
  listeners.add(listener);
  if (!timer) {
    lastTickMs = Date.now();
    timer = setInterval(() => {
      lastTickMs = Date.now();
      for (const notify of listeners) {
        notify();
      }
    }, ANIMATION_CLOCK_INTERVAL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

const subscribeNoop = (): (() => void) => () => {};
const snapshotInactive = (): number => 0;

/**
 * Latest clock timestamp, quantized to `granularityMs`. The component
 * re-renders only when the quantized value changes: a 1000ms granularity
 * re-renders once per second even though the clock ticks more frequently.
 *
 * `active: false` unsubscribes and freezes the value at 0 so idle
 * components cost nothing.
 */
export function useAnimationTick(
  granularityMs: number = ANIMATION_CLOCK_INTERVAL_MS,
  active = true
): number {
  return useSyncExternalStore(
    active ? subscribeToClock : subscribeNoop,
    active
      ? () => Math.floor(lastTickMs / granularityMs) * granularityMs
      : snapshotInactive
  );
}
