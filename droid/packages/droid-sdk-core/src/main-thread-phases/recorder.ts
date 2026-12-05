/**
 * Exclusive-time accounting of a renderer main thread's work by a closed set
 * of phases; see `MainThreadPhaseRecorder` for the accounting model.
 */

import { MAIN_THREAD_PHASES } from './constants';
import { MainThreadPhase } from './enums';

import type { MainThreadPhaseReading, MainThreadPhaseTotals } from './types';

interface OpenPhase {
  phase: MainThreadPhase;
  /** When the phase last became the innermost one, or PAUSED while a nested phase runs. */
  resumedAtMs: number;
}

const PAUSED = -1;

const CALIBRATION_PAIRS = 2_000;

/**
 * Microtask generations the closing microtask lets run before it ends a
 * task's phase. Each generation runs the continuations the previous one
 * queued, so a closer queued once ends the phase after the first generation
 * while a daemon RPC reply resumes its caller four generations later
 * (deferred, async wrapper, `Promise.all`, the caller's `await`); eight
 * leaves room for the React flush that caller's state update queues. Chains
 * deeper than this run after the phase ends and are uncovered.
 */
const MICROTASK_CHECKPOINT_GENERATIONS = 8;

function emptyTotals(): Record<MainThreadPhase, MainThreadPhaseTotals> {
  const totals = {} as Record<MainThreadPhase, MainThreadPhaseTotals>;
  for (const phase of MAIN_THREAD_PHASES) {
    totals[phase] = { count: 0, totalMs: 0 };
  }
  return totals;
}

/**
 * Exclusive-time accounting of a thread's work by a closed set of phases,
 * for a renderer main thread that is never idle long enough for one-shot
 * spans: thousands of short regions per minute, read out as one table
 * instead of one span per region.
 *
 * `begin`/`end` keep a stack. Time counts toward the innermost open phase, so
 * phases never double count and the totals add up to the time spent inside
 * any phase. `read` returns the running totals since the recorder started
 * and changes nothing, so a reading nobody consumed costs nothing: whoever
 * reads differences two readings it accepted, and the result is exact over
 * that interval. A phase still open at a reading has the time it has spent
 * so far in the totals, so no interval's totals exceed its length; the
 * region's count lands where it ends.
 *
 * The recorder never logs, and it accounts for its own cost: each call's
 * price is calibrated once and multiplied by the call count. It allocates
 * one stack frame per `begin` and, for a task phase, the captured hop
 * closure the closing microtask re-queues.
 */
export class MainThreadPhaseRecorder {
  private readonly now: () => number;

  private readonly stack: OpenPhase[] = [];

  private readonly totals = emptyTotals();

  private calls = 0;

  private mismatchedEnds = 0;

  private costPerCallMs: number | undefined;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  begin(phase: MainThreadPhase): void {
    const nowMs = this.now();
    this.calls += 1;
    const open = this.stack[this.stack.length - 1];
    if (open) {
      this.totals[open.phase].totalMs += nowMs - open.resumedAtMs;
      open.resumedAtMs = PAUSED;
    }
    this.stack.push({ phase, resumedAtMs: nowMs });
  }

  end(phase: MainThreadPhase): void {
    const nowMs = this.now();
    this.calls += 1;
    let index = this.stack.length - 1;
    while (index >= 0 && this.stack[index]!.phase !== phase) index -= 1;
    if (index < 0) {
      this.mismatchedEnds += 1;
      return;
    }
    if (index !== this.stack.length - 1) this.mismatchedEnds += 1;
    // Frames above the matched one were never ended: close them here so
    // their time is attributed rather than leaking into every later phase.
    while (this.stack.length > index) {
      const closing = this.stack.pop()!;
      const totals = this.totals[closing.phase];
      if (closing.resumedAtMs !== PAUSED) {
        totals.totalMs += nowMs - closing.resumedAtMs;
      }
      totals.count += 1;
    }
    const resumed = this.stack[this.stack.length - 1];
    if (resumed) resumed.resumedAtMs = nowMs;
  }

  run<T>(phase: MainThreadPhase, fn: () => T): T {
    this.begin(phase);
    try {
      return fn();
    } finally {
      this.end(phase);
    }
  }

  /**
   * Runs a task's callback and keeps the phase open through the microtask
   * checkpoint that follows it: React flushes sync-lane renders there, and
   * promise continuations the callback queued run there, all still inside
   * the task.
   */
  runTask(phase: MainThreadPhase, fn: () => void): void {
    this.begin(phase);
    try {
      fn();
    } finally {
      this.endAtMicrotaskCheckpoint(phase);
    }
  }

  /**
   * Ends the phase once the microtask checkpoint has run the continuations
   * of what the phase's code queued, up to `MICROTASK_CHECKPOINT_GENERATIONS`
   * deep. Only microtasks run between the hops, so none of the time they
   * attribute belongs to another task; each hop counts as a recorder call,
   * which prices it above its cost.
   */
  endAtMicrotaskCheckpoint(phase: MainThreadPhase): void {
    let generations = MICROTASK_CHECKPOINT_GENERATIONS;
    const hop = (): void => {
      generations -= 1;
      if (generations === 0) {
        this.end(phase);
        return;
      }
      this.calls += 1;
      queueMicrotask(hop);
    };
    queueMicrotask(hop);
  }

  /** The running totals since the recorder started; changes nothing. */
  read(): MainThreadPhaseReading {
    const atMs = this.now();
    const open = this.stack[this.stack.length - 1];
    if (open) {
      this.totals[open.phase].totalMs += atMs - open.resumedAtMs;
      open.resumedAtMs = atMs;
    }
    const phases = {} as Record<MainThreadPhase, MainThreadPhaseTotals>;
    for (const phase of MAIN_THREAD_PHASES) {
      phases[phase] = { ...this.totals[phase] };
    }
    return {
      atMs,
      phases,
      recorderCalls: this.calls,
      recorderOverheadMs: this.calls * this.calibratedCostPerCallMs(),
      mismatchedEnds: this.mismatchedEnds,
      openDepth: this.stack.length,
    };
  }

  /**
   * Calibrated on the first `read`, off the startup path: a scratch recorder
   * runs begin/end pairs through the same code and clock.
   */
  private calibratedCostPerCallMs(): number {
    if (this.costPerCallMs !== undefined) return this.costPerCallMs;
    const scratch = new MainThreadPhaseRecorder(this.now);
    const startedAtMs = this.now();
    for (let pair = 0; pair < CALIBRATION_PAIRS; pair += 1) {
      scratch.begin(MainThreadPhase.DaemonFrameDecode);
      scratch.end(MainThreadPhase.DaemonFrameDecode);
    }
    this.costPerCallMs = (this.now() - startedAtMs) / (CALIBRATION_PAIRS * 2);
    return this.costPerCallMs;
  }
}

let recorder: MainThreadPhaseRecorder | undefined;

/** The process-wide recorder every phase owner records on. */
export function getMainThreadPhaseRecorder(): MainThreadPhaseRecorder {
  recorder ??= new MainThreadPhaseRecorder();
  return recorder;
}
