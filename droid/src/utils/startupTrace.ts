import {
  SpanAttribute,
  SpanName,
  StartupOperationOutcome,
  computeStartupStateDigest,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';
import { getErrorKind } from '@factory/utils/errors/errorCode';
import { isAbortError } from '@factory/utils/function/isAbortError';
import { isTimeoutError } from '@factory/utils/function/timeout';

import type { logWarn } from '@factory/logging';
import type {
  StartupOperationScope,
  StartupPhase,
} from '@factory/logging/tracing/startup';
import type { Attributes } from '@opentelemetry/api';

type StartupBoundary =
  | 'shell_paint'
  | 'discovery_complete'
  | 'first_paint'
  | 'input_mounted'
  | 'agent_ready';
type StartupMilestone =
  | 'render_called'
  | 'first_react_commit'
  | 'bootstrap_complete'
  | 'folder_trust_prompt'
  | 'remote_session_open'
  | 'ready'
  | 'exit_before_ready';
type StartupPhaseOptions<T> = {
  operation?: StartupOperationScope;
  stateDigest?: (result: T) => unknown;
  /**
   * Bounded result attributes stamped on the completed phase operation
   * (e.g. the selected terminal appearance). Values must stay
   * low-cardinality; unbounded results belong in `stateDigest`.
   */
  attributes?: (result: T) => Attributes;
  /**
   * The operation's own abort owner. A failure after it aborted records the
   * phase as cancelled rather than errored.
   */
  signal?: AbortSignal;
  /** A completed operation can still report that it skipped its work. */
  outcome?: (result: T) => StartupOperationOutcome;
};

const recordedRootEvents = new Set<StartupBoundary | StartupMilestone>();
let resolveInputMounted: (() => void) | undefined;
const inputMountedPromise = new Promise<void>((resolve) => {
  resolveInputMounted = resolve;
});
let resolveFirstPaint: (() => void) | undefined;
const firstPaintPromise = new Promise<void>((resolve) => {
  resolveFirstPaint = resolve;
});
let resolveStartupSettled: (() => void) | undefined;
const startupSettledPromise = new Promise<void>((resolve) => {
  resolveStartupSettled = resolve;
});

type StartupWarningEmitter = (warn: typeof logWarn) => void;

/**
 * Queues a warning until startup settles, then loads the logging
 * implementation without putting it on the pre-paint module graph.
 *
 * The emitter receives `logWarn` and must call it with a literal message so
 * every emission site stays statically keyed for log grouping; put per-call
 * values in the metadata argument, never in the message.
 */
export function deferStartupWarning(emit: StartupWarningEmitter): void {
  void startupSettledPromise
    .then(() => import('@factory/logging'))
    .then(({ logWarn: warn }) => emit(warn))
    .catch(() => undefined);
}

/**
 * Terminal outcome of a startup operation that threw. Only aborts the
 * owner requested are cancellations; an abort-shaped network failure stays
 * an error.
 */
export function classifyStartupFailureOutcome(
  error: unknown,
  signal?: AbortSignal
): StartupOperationOutcome {
  if (signal?.aborted && isAbortError(error)) {
    return StartupOperationOutcome.Cancelled;
  }
  return isTimeoutError(error)
    ? StartupOperationOutcome.Timeout
    : StartupOperationOutcome.Error;
}

async function resolveStateDigest<T>(
  selector: ((result: T) => unknown) | undefined,
  phaseResult: T
): Promise<string | undefined> {
  if (!selector) return undefined;
  try {
    return await computeStartupStateDigest(selector(phaseResult));
  } catch (error) {
    deferStartupWarning((warn) =>
      warn('[Startup] Failed to compute startup state digest', {
        reason: getErrorKind(error),
      })
    );
    return undefined;
  }
}

export async function runBlockingStartupPhase<T>(
  phase: StartupPhase,
  operation: () => Promise<T>,
  options: StartupPhaseOptions<T> = {}
): Promise<T> {
  const recorder = getStartupTraceRecorder();
  const operationScope =
    options.operation ??
    recorder.openOperation({
      name: SpanName.CLI_STARTUP_PHASE,
      phase,
    });
  try {
    const result = await operationScope.runInContext(operation);
    const stateDigest = await resolveStateDigest(options.stateDigest, result);
    const attributes = {
      ...options.attributes?.(result),
      ...(stateDigest === undefined
        ? {}
        : { [SpanAttribute.FACTORY_STARTUP_STATE_DIGEST]: stateDigest }),
    };
    operationScope.end({
      outcome: options.outcome?.(result) ?? StartupOperationOutcome.Success,
      ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    });
    return result;
  } catch (error) {
    operationScope.end({
      outcome: classifyStartupFailureOutcome(error, options.signal),
    });
    throw error;
  }
}

/**
 * Releases warnings deferred by the startup-safe module graph.
 *
 * Use from canonical startup completion, failure, and shutdown hooks so an
 * entrypoint that never reaches interactive input readiness cannot retain the
 * warning queue for the lifetime of the process.
 */
export function settleDeferredStartupWarnings(): void {
  resolveStartupSettled?.();
  resolveStartupSettled = undefined;
}

let rootCloseAttributesProvider: (() => Attributes) | undefined;

/**
 * Registers the projection layer's close-time attributes (resume, cohort,
 * daemon state, computer id) so the single close at the truthful boundary
 * carries them. This module owns *when* the root closes; the provider owns
 * *what* the close is labeled with. Without a registered provider the close
 * happens unlabeled and, before drain, the recorder's fill-only merge lets a
 * later projected close supply missing keys.
 */
export function setStartupRootCloseAttributesProvider(
  provider: () => Attributes
): void {
  rootCloseAttributesProvider = provider;
}

let pendingInputMountedPhaseId: number | undefined;

/** Starts the post-render phase that ends when focused input is mounted. */
export function beginStartupPhaseUntilInputMounted(phase: StartupPhase): void {
  if (
    pendingInputMountedPhaseId !== undefined ||
    recordedRootEvents.has('input_mounted')
  ) {
    return;
  }
  pendingInputMountedPhaseId = getStartupTraceRecorder().beginOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase,
  });
}

/** Ends the pending post-render input-mount phase, if one exists. */
export function settleStartupPhaseUntilInputMounted(
  outcome: StartupOperationOutcome = StartupOperationOutcome.Success
): void {
  if (pendingInputMountedPhaseId === undefined) return;
  const operationId = pendingInputMountedPhaseId;
  pendingInputMountedPhaseId = undefined;
  getStartupTraceRecorder().endOperation(operationId, { outcome });
}

function recordRootEvent(
  event: StartupBoundary | StartupMilestone,
  outcome: StartupOperationOutcome = StartupOperationOutcome.Success
): boolean {
  if (recordedRootEvents.has(event)) return false;
  const recorder = getStartupTraceRecorder();
  // A later trust prompt must not retroactively reclassify startup.
  if (event === 'folder_trust_prompt' && recorder.isRootClosed()) return false;
  if (event === 'agent_ready') {
    // A failure close already owns the root: the readiness gate continuation
    // that arrives afterwards must not record readiness beside it. Scoped to
    // agent_ready because first_paint and input_mounted can legitimately land
    // in the same React commit as a failure close (child effects run before
    // parent effects) and still describe what the user saw.
    if (recorder.isRootClosed()) return false;
    recordedRootEvents.add(event);
    recorder.addRootEvent(event, {
      [SpanAttribute.FACTORY_STARTUP_OUTCOME]: outcome,
    });
    settleDeferredStartupWarnings();
    // Close the recorder here so the root timestamp is the truthful
    // internal interaction-readiness instant, labeled with the projection
    // layer's registered attributes when it has loaded and carrying the
    // gate's outcome so a degraded readiness closes the root as such.
    // External input_ready remains the PTY-observed composer echo owned by
    // the startup harness.
    recorder.closeRoot(rootCloseAttributesProvider?.(), outcome);
    return true;
  }
  recordedRootEvents.add(event);
  recorder.addRootEvent(event);
  if (event === 'first_paint') {
    resolveFirstPaint?.();
    resolveFirstPaint = undefined;
  }
  if (event === 'input_mounted') {
    settleStartupPhaseUntilInputMounted();
    resolveInputMounted?.();
    resolveInputMounted = undefined;
  }
  return true;
}

/**
 * Records a once-only startup boundary. Returns whether this call recorded
 * it; the projection wrapper in `startupLatency` consumes the dedupe result
 * to skip re-projecting an already-recorded boundary. Only `agent_ready`
 * carries an outcome: the readiness gate's result, which also closes the
 * root.
 */
export function recordStartupBoundary(
  boundary: StartupBoundary,
  outcome?: StartupOperationOutcome
): boolean {
  return recordRootEvent(boundary, outcome);
}

/** Records a once-only lifecycle milestone as a startup root-span event. */
export function recordStartupMilestone(milestone: StartupMilestone): void {
  recordRootEvent(milestone);
}

export function hasRecordedStartupEvent(
  event: StartupBoundary | StartupMilestone
): boolean {
  return recordedRootEvents.has(event);
}

export function waitForStartupInputMounted(): Promise<void> {
  return inputMountedPromise;
}

/**
 * Resolves once `first_paint` has been recorded, whether through this
 * module's low-level API or the projected wrapper in `startupLatency`.
 */
export function waitForStartupFirstPaint(): Promise<void> {
  return firstPaintPromise;
}
