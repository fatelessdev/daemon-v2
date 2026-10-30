import {
  emitDroidLog,
  injectDroidTraceContext,
  recordDroidMetric,
  type DroidObservability,
  type DroidTraceContextCarrier,
} from '@factory/droid-sdk-core/observability';

import { defaultExecCoreDeps } from './default-deps.js';
import { logWarn } from './deps.js';

import type { LogMetadata } from './metadata/types.js';
import type { ExecCoreDeps, Logger, Metrics, Tracing } from './types.js';

function createSinkFailureOptions(fallback: Logger): {
  onError(sinkError: unknown): void;
} {
  return {
    onError(sinkError: unknown): void {
      logWarn(fallback, '[droid-sdk observability] customer sink threw', {
        cause: sinkError,
      });
    },
  };
}

/**
 * Metadata keys whose values carry raw child-process output or message
 * content. These never reach a customer-supplied observability sink; only
 * their byte length is forwarded. The internal Factory logger (the fallback
 * path) still receives the raw value as Factory's own telemetry.
 */
const CONTENT_BEARING_KEYS = ['output', 'preview', 'stderrTail'] as const;

/**
 * Replace raw content values in `metadata` with a `<key>ByteLength` count so
 * customer sinks observe size without ever seeing stdout/stderr/message text.
 */
function redactContentForCustomerSink(
  metadata: LogMetadata | undefined
): LogMetadata | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  let redacted: LogMetadata | undefined;
  for (const key of CONTENT_BEARING_KEYS) {
    if (!(key in metadata)) {
      continue;
    }
    redacted ??= { ...metadata };
    const value = redacted[key];
    delete redacted[key];
    if (typeof value === 'string') {
      redacted[`${key}ByteLength`] = new TextEncoder().encode(value).byteLength;
    }
  }
  return redacted ?? metadata;
}

function createLogger(
  observability: DroidObservability | undefined,
  fallback: Logger
): Logger {
  const sink = observability?.logger;
  if (!sink) {
    return fallback;
  }
  const sinkObservability: DroidObservability = { logger: sink };
  const sinkFailureOptions = createSinkFailureOptions(fallback);

  return {
    info(message, metadata) {
      emitDroidLog(
        sinkObservability,
        {
          level: 'info',
          name: 'droid.sdk.info',
          message,
          attributes: redactContentForCustomerSink(metadata),
        },
        sinkFailureOptions
      );
    },
    warn(message, metadata) {
      emitDroidLog(
        sinkObservability,
        {
          level: 'warn',
          name: 'droid.sdk.warn',
          message,
          attributes: redactContentForCustomerSink(metadata),
        },
        sinkFailureOptions
      );
    },
    exception(error, message, metadata) {
      emitDroidLog(
        sinkObservability,
        {
          level: 'error',
          name: 'droid.sdk.error',
          message,
          attributes: redactContentForCustomerSink(metadata),
          error,
        },
        sinkFailureOptions
      );
    },
  };
}

function createMetrics(
  observability: DroidObservability | undefined,
  fallback: Metrics,
  failureLogger: Logger
): Metrics {
  const sink = observability?.metrics;
  if (!sink) {
    return fallback;
  }
  const sinkObservability: DroidObservability = { metrics: sink };
  const sinkFailureOptions = createSinkFailureOptions(failureLogger);

  return {
    addToCounter(metric, value, tags) {
      recordDroidMetric(
        sinkObservability,
        {
          name: metric,
          kind: 'counter',
          value,
          unit: '1',
          attributes: tags,
        },
        sinkFailureOptions
      );
    },
    recordDuration(metric, valueMs, tags) {
      recordDroidMetric(
        sinkObservability,
        {
          name: metric,
          kind: 'histogram',
          value: valueMs,
          unit: 'ms',
          attributes: tags,
        },
        sinkFailureOptions
      );
    },
  };
}

function createTracing(
  observability: DroidObservability | undefined,
  fallback: Tracing,
  failureLogger: Logger
): Tracing {
  const sink = observability?.tracing;
  if (!sink) {
    return fallback;
  }
  const sinkObservability: DroidObservability = { tracing: sink };
  const sinkFailureOptions = createSinkFailureOptions(failureLogger);

  return {
    getCurrentContext() {
      return {};
    },
    injectContext(meta) {
      const carrier: DroidTraceContextCarrier = {};
      // A throwing provider yields no trace context rather than a partial one.
      if (
        !injectDroidTraceContext(sinkObservability, carrier, sinkFailureOptions)
      ) {
        return;
      }
      if (carrier.traceparent !== undefined) {
        meta.traceparent = carrier.traceparent;
      }
      if (carrier.tracestate !== undefined) {
        meta.tracestate = carrier.tracestate;
      }
    },
  };
}

export function resolveExecCoreDeps(
  observability: DroidObservability | undefined,
  fallback: ExecCoreDeps = defaultExecCoreDeps
): ExecCoreDeps {
  return {
    logger: createLogger(observability, fallback.logger),
    metrics: createMetrics(observability, fallback.metrics, fallback.logger),
    tracing: createTracing(observability, fallback.tracing, fallback.logger),
    commandResolver: fallback.commandResolver,
    factoryPathResolver: fallback.factoryPathResolver,
    environmentResolver: fallback.environmentResolver,
  };
}
