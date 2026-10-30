import { errorMonitor } from 'node:events';

import type { Writable } from 'node:stream';

type WriteCallback = (error: Error | null | undefined) => void;
type WriteEncoding = Parameters<Writable['setDefaultEncoding']>[0];

type TrackedStream = {
  inFlight: number;
  /** The stream errored or closed; queued bytes can no longer be delivered. */
  terminated: boolean;
  /** Released when `inFlight` returns to zero or the stream terminates. */
  waiters: Array<() => void>;
};

const trackedStreams = new WeakMap<Writable, TrackedStream>();

function release(tracked: TrackedStream): void {
  const { waiters } = tracked;
  tracked.waiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * Track a command-owned output stream before its first write so it can be drained.
 *
 * Once the kernel pipe buffer is full, both runtimes the CLI ships on finish
 * a piped write asynchronously, and `process.exit()` discards whatever is
 * still queued. Neither exposes that queue after the fact in a portable way:
 * Node reports it through `writableLength`, while Bun's stdio fast path
 * bypasses the Writable state entirely, short-circuits empty writes, and only
 * reports back through the write callback. The callback is the one signal
 * both honor, so every write is given one here.
 */
export function trackWrites(stream: Writable): void {
  if (trackedStreams.has(stream)) return;
  const tracked: TrackedStream = {
    inFlight: 0,
    terminated: false,
    waiters: [],
  };
  trackedStreams.set(stream, tracked);

  // Bun reports a broken pipe through 'error' alone and Node follows it with
  // 'close'. `errorMonitor` observes without handling, so an error nobody
  // else listens for still surfaces exactly as it did before tracking.
  const terminate = (): void => {
    tracked.terminated = true;
    release(tracked);
  };
  stream.on(errorMonitor, terminate);
  stream.on('close', terminate);

  // `.call` on the overloaded method resolves to its last overload only, so
  // each call shape is forwarded through its own view of the original.
  const writeWithCallback: (
    this: Writable,
    chunk: unknown,
    callback: WriteCallback
  ) => boolean = stream.write;
  const writeWithEncoding: (
    this: Writable,
    chunk: unknown,
    encoding: WriteEncoding,
    callback: WriteCallback
  ) => boolean = stream.write;
  stream.write = (
    chunk: unknown,
    encoding?: WriteEncoding | WriteCallback,
    callback?: WriteCallback
  ): boolean => {
    const [bufferEncoding, userCallback] =
      typeof encoding === 'function'
        ? [undefined, encoding]
        : [encoding, callback];
    tracked.inFlight += 1;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      tracked.inFlight -= 1;
      if (tracked.inFlight === 0) release(tracked);
    };
    const onComplete: WriteCallback = (error) => {
      // A write the caller queues from its callback must be counted before
      // this one is released, or a drain between the two would miss it.
      try {
        userCallback?.(error);
      } finally {
        settle();
      }
    };
    try {
      return bufferEncoding === undefined
        ? writeWithCallback.call(stream, chunk, onComplete)
        : writeWithEncoding.call(stream, chunk, bufferEncoding, onComplete);
    } catch (error) {
      // A synchronous rejection (invalid chunk, closed handle) never reaches
      // the callback, so it must not be counted as still in flight.
      settle();
      throw error;
    }
  };
}

function isIdle(tracked: TrackedStream): boolean {
  return tracked.inFlight === 0 || tracked.terminated;
}

/**
 * Drain tracked output streams before releasing command-scoped error handlers.
 * Resolves once every given stream is idle at the same time. A write
 * callback on one stream can queue output on another that an earlier pass
 * already found idle, so the pass repeats until nothing is left anywhere.
 */
export async function drainWrites(...streams: Writable[]): Promise<void> {
  const tracked = streams.flatMap((stream) => trackedStreams.get(stream) ?? []);
  do {
    await Promise.all(
      tracked
        .filter((entry) => !isIdle(entry))
        .map(
          (entry) =>
            new Promise<void>((resolve) => {
              entry.waiters.push(resolve);
            })
        )
    );
  } while (!tracked.every(isIdle));
}

/** Arm before the first command output; writes made earlier are not tracked. */
export function trackStdioWrites(): void {
  trackWrites(process.stdout);
  trackWrites(process.stderr);
}

/**
 * Resolves once every tracked stdout and stderr write has reached the kernel
 * or the stream can no longer deliver it. Unbounded on purpose: the wait ends
 * on the same terms a blocking `write(2)` gives any other program, when the
 * reader consumes the output or goes away.
 */
export function drainStdio(): Promise<void> {
  return drainWrites(process.stdout, process.stderr);
}

export const __testing = Object.freeze({ trackWrites, drainWrites });
