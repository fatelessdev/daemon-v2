/**
 * Timing and error-description helpers that the `droid doctor` probes
 * share. Each check maps its probe failures to a diagnostic result, so a
 * defect that reaches run.ts is a doctor bug.
 */
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';

import { findErrorCause } from '@factory/utils/errors/errorCode';

import { ProbeTimeout } from '@/entrypoints/doctor/errors';
import type { ProbeFailure } from '@/entrypoints/doctor/types';

import type { DiagnosticResult } from '@factory/runtime/diagnostics';

/** Milliseconds from a monotonic origin, for elapsed time only, not timestamps. */
export const monotonicMillis = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1_000_000
);

/**
 * Fails with {@link ProbeTimeout} when the probe does not finish in time.
 * The probe is interrupted, so an interruptible probe also closes its socket.
 */
export function failAfter(timeoutMs: number, operation: string) {
  return <A, E, R>(
    self: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | ProbeTimeout, R> =>
    self.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new ProbeTimeout({ operation, timeoutMs })),
      })
    );
}

export function toMillis(duration: Duration.Duration): number {
  return Math.round(Duration.toMillis(duration));
}

/** Runs a probe that cannot fail and records how long it took. */
export function withDuration<R>(
  probe: Effect.Effect<DiagnosticResult, never, R>
): Effect.Effect<DiagnosticResult, never, R> {
  return Effect.timed(probe).pipe(
    Effect.map(([elapsed, result]) => ({
      ...result,
      durationMs: toMillis(elapsed),
    }))
  );
}

/** The errno code of a Node.js system error, e.g. `ECONNREFUSED`. */
export function errorCode(error: unknown): string | undefined {
  return Predicate.hasProperty(error, 'code') && Predicate.isString(error.code)
    ? error.code
    : undefined;
}

/**
 * The first error code on an error's `cause` chain, such as `ENOTFOUND` or
 * a TLS code. A request row reports only this: a message can carry text a
 * peer wrote, or a proxy URL's user name that a failed lookup read as a host.
 */
export function causeCode(error: unknown): string | undefined {
  return errorCode(findErrorCause(error, (cause) => Boolean(errorCode(cause))));
}

/** Flatten an error and its `cause` chain into one readable message. */
export function describeNetworkError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      const code = errorCode(current);
      const message = code ? `${current.message} (${code})` : current.message;
      if (!parts.includes(message)) {
        parts.push(message);
      }
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(' \u2190 ') || 'unknown error';
}

export function describeProbeFailure(error: ProbeFailure): string {
  return error._tag === 'ProbeTimeout'
    ? `${error.operation} timed out after ${error.timeoutMs}ms`
    : describeNetworkError(error.cause);
}
