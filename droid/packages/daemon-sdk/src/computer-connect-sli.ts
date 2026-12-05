import { v4 as uuidv4 } from 'uuid';

import { getComputerConnectRetryBucket } from './computer-connect-intent';
import { SUPERSEDED_FAILURE_REASON } from './constants';
import { logWarn, OtelTracing } from './deps';
import {
  Metric,
  SpanAttribute,
  ComputerConnectAttemptTrigger,
  ComputerConnectStartType,
} from './enums';
import {
  ComputeLimitExceededError,
  ConnectAttemptSupersededError,
  RelayConnectionError,
  RequestTimeoutError,
} from './errors';
import { Metrics } from './metrics';
import { ConnectionFailureReason } from './session/enums';
import { ConnectionFailureError } from './session/errors';

import type {
  Attributes,
  ComputerConnectDialOutcome,
  MetricLabels,
  ComputerConnectAttemptContext,
  ComputerConnectSliOptions,
  ComputerConnectSliRunContext,
} from './types';

const DAEMON_AUTHENTICATE_METHOD = 'daemon.authenticate';

/**
 * Cap episode-lifetime duration samples at one hour to bound reconnect outliers.
 * Readiness latency is measured separately; attempt counts and time-to-ready
 * samples are not clamped by this cap.
 */
const MAX_COMPUTER_CONNECT_SLI_DURATION_MS = 60 * 60 * 1000; // 1 hour

type ConnectOutcome = 'success' | 'failure';

function getMetricLabels({
  options,
  attemptTrigger,
  outcome,
  failureReason,
  startType,
}: {
  options: ComputerConnectSliOptions;
  attemptTrigger: ComputerConnectAttemptTrigger;
  outcome?: ConnectOutcome;
  failureReason?: string;
  startType?: ComputerConnectStartType;
}): MetricLabels {
  return {
    surface: options.surface,
    ...(options.provider && { providerType: options.provider }),
    ...(options.audience && { audience: options.audience }),
    ...(options.computerId && { computerId: options.computerId }),
    ...(options.deploymentId && { deploymentId: options.deploymentId }),
    attemptTrigger,
    ...(outcome && { outcome }),
    ...(failureReason && { failureReason }),
    ...(startType && { startType }),
    ...(options.connectIntent && {
      retryBucket: getComputerConnectRetryBucket(
        options.connectIntent.retryCount
      ),
    }),
  };
}

/**
 * Computer identity keys for client spans: the one builder the connect,
 * ensure-running and SLI sites share, so required keys cannot drift. Writes
 * the deprecated `factory.machine.provider` alias alongside the canonical key.
 */
export function getComputerSpanIdentity({
  computerId,
  provider,
  deploymentId,
}: Pick<
  ComputerConnectSliOptions,
  'computerId' | 'provider' | 'deploymentId'
>): Record<string, string> {
  return {
    ...(computerId && { [SpanAttribute.FACTORY_COMPUTER_ID]: computerId }),
    ...(provider && {
      [SpanAttribute.FACTORY_COMPUTER_PROVIDER]: provider,
      [SpanAttribute.FACTORY_MACHINE_PROVIDER]: provider,
    }),
    ...(deploymentId && {
      [SpanAttribute.FACTORY_COMPUTE_DEPLOYMENT_ID]: deploymentId,
    }),
  };
}

function getTraceAttributes(
  context: ComputerConnectAttemptContext,
  options: ComputerConnectSliOptions,
  outcome?: ConnectOutcome,
  failureReason?: string,
  startType?: ComputerConnectStartType
): Record<string, string> {
  return {
    [SpanAttribute.FACTORY_CLIENT_SURFACE]: options.surface,
    ...getComputerSpanIdentity(options),
    [SpanAttribute.FACTORY_COMPUTER_CONNECT_ATTEMPT_ID]:
      context.connectAttemptId,
    [SpanAttribute.FACTORY_COMPUTER_CONNECT_ATTEMPT_TRIGGER]:
      context.connectAttemptTrigger,
    ...(outcome && {
      [SpanAttribute.FACTORY_COMPUTER_CONNECT_OUTCOME]: outcome,
    }),
    ...(failureReason && {
      [SpanAttribute.FACTORY_COMPUTER_CONNECT_FAILURE_REASON]: failureReason,
    }),
    ...(startType && {
      [SpanAttribute.FACTORY_COMPUTER_CONNECT_START_TYPE]: startType,
    }),
  };
}

/**
 * Maps a computer-connect error to a low-cardinality failure-reason label,
 * bucketing 30s daemon.authenticate hangs into a dedicated `daemon_auth_timeout`.
 */
export function getComputerConnectFailureReason(error: unknown): string {
  if (error instanceof ConnectionFailureError) {
    if (
      error.reason === ConnectionFailureReason.DaemonTimeout &&
      error.originalError instanceof RequestTimeoutError &&
      error.originalError.method === DAEMON_AUTHENTICATE_METHOD
    ) {
      return 'daemon_auth_timeout';
    }
    return error.reason;
  }

  if (error instanceof RelayConnectionError) {
    return error.reason;
  }

  if (error instanceof RequestTimeoutError) {
    return error.method === DAEMON_AUTHENTICATE_METHOD
      ? 'daemon_auth_timeout'
      : 'daemon_timeout';
  }

  if (error instanceof ComputeLimitExceededError) {
    return ConnectionFailureReason.ComputeLimitExceeded;
  }

  if (error instanceof Error && error.name === 'AbortError') {
    return 'aborted';
  }

  return ConnectionFailureReason.Unknown;
}

/**
 * Wraps one root computer-connect episode, emitting a single attempt-count
 * increment plus a duration histogram sample labeled by surface/provider/trigger/
 * outcome regardless of how many retries `run` performs internally.
 *
 * `run` receives an attempt context whose `setStartType` records cold vs warm
 * start as a metric label. `isSuccess` classifies a resolved result as success or
 * `not_fully_connected` failure without throwing; thrown errors are always failures.
 */
export async function recordComputerConnectSli<T>(
  options: ComputerConnectSliOptions,
  run: (context: ComputerConnectSliRunContext) => Promise<T>,
  isSuccess: (result: T) => boolean = () => true
): Promise<T> {
  // Browser context managers do not preserve ambient context across awaits.
  // Capture the root connect span synchronously and pass it to all metrics.
  const traceContext = options.traceContext ?? OtelTracing.getCurrentContext();
  // When the caller captured the root span, stamp attributes directly on it.
  // After `run`'s awaits the browser OTel context no longer reliably holds the
  // span, so `setActiveSpanAttributes` silently no-ops on the polling path and
  // the span loses outcome/start_type. Fall back to the active span only when
  // no span was supplied, so non-browser callers keep working unchanged.
  const stampSpanAttributes = (attributes: Attributes) => {
    if (options.span) {
      options.span.setAttributes(attributes);
      return;
    }
    OtelTracing.setActiveSpanAttributes(attributes);
  };
  const attemptTrigger =
    options.attemptTrigger ?? ComputerConnectAttemptTrigger.Unknown;
  const startedAtMs = Date.now();
  let startType: ComputerConnectStartType | undefined;
  let timeToReadyRecorded = false;
  const reportDialOutcome = (outcome: ComputerConnectDialOutcome) => {
    try {
      options.connectIntent?.reportDialOutcome?.(outcome);
    } catch (error) {
      logWarn('[Daemon] Connect intent dial report failed', { cause: error });
    }
  };

  const context: ComputerConnectSliRunContext = {
    connectAttemptId: uuidv4(),
    connectAttemptTrigger: attemptTrigger,
    setStartType: (nextStartType) => {
      startType = nextStartType;
      reportDialOutcome({ startType: nextStartType });
    },
    markReady: () => {
      if (timeToReadyRecorded) {
        return;
      }
      timeToReadyRecorded = true;
      // The ready milestone predates the final outcome, so it is labelled
      // without an outcome/failureReason: a time-to-ready sample means the
      // daemon reached a usable state, even if the broader episode later
      // failed downstream (e.g. session init).
      Metrics.recordHistogram(
        Metric.FACTORY_APP_COMPUTER_CONNECT_SLI_TIME_TO_READY_MS,
        Date.now() - startedAtMs,
        getMetricLabels({ options, attemptTrigger, startType }),
        { traceContext }
      );
    },
  };

  stampSpanAttributes({
    ...getTraceAttributes(context, options),
    ...(options.connectIntent && {
      [SpanAttribute.FACTORY_COMPUTER_CONNECT_INTENT_ID]:
        options.connectIntent.connectIntentId,
      [SpanAttribute.FACTORY_COMPUTER_CONNECT_RETRY_COUNT]:
        options.connectIntent.retryCount,
    }),
  });
  reportDialOutcome({ traceContext });

  const recordOutcome = (outcome: ConnectOutcome, failureReason?: string) => {
    const durationMs = Math.min(
      Date.now() - startedAtMs,
      MAX_COMPUTER_CONNECT_SLI_DURATION_MS
    );
    const labels = getMetricLabels({
      options,
      attemptTrigger,
      outcome,
      failureReason,
      startType,
    });
    stampSpanAttributes(
      getTraceAttributes(context, options, outcome, failureReason, startType)
    );
    Metrics.addToCounter(
      Metric.FACTORY_APP_COMPUTER_CONNECT_SLI_ATTEMPT_COUNT,
      1,
      labels,
      { traceContext }
    );
    Metrics.recordHistogram(
      Metric.FACTORY_APP_COMPUTER_CONNECT_SLI_DURATION_MS,
      durationMs,
      labels,
      { traceContext }
    );
    reportDialOutcome({
      ...(startType && { startType }),
      ...(failureReason && { failureReason }),
    });
  };

  try {
    const result = await run(context);
    if (!isSuccess(result)) {
      recordOutcome('failure', 'not_fully_connected');
      return result;
    }
    // Fast paths resolve successfully without entering the poll loop's
    // readiness milestone (e.g. an already-connected computer). Record it here
    // as an idempotent fallback so zero-latency warm reuse is still
    // represented in the time-to-ready histogram instead of being biased away.
    context.markReady?.();
    recordOutcome('success');
    return result;
  } catch (error) {
    // The replaced setup fails with whatever the abort surfaced as, so the
    // abort reason is the only reliable signal that it was superseded.
    recordOutcome(
      'failure',
      options.signal?.reason instanceof ConnectAttemptSupersededError
        ? SUPERSEDED_FAILURE_REASON
        : getComputerConnectFailureReason(error)
    );
    throw error;
  }
}
