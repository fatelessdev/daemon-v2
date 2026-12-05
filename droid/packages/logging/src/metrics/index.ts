import { METRICS_PREFIX } from '../constants';
import { ExecutionEnvironment } from '../enums';
import { logInfo } from '../log';
import { LogOptions } from '../metadata/types';
import { getRequestStore } from '../requestLocal';
import { TelemetryClient } from '../telemetryClient';
import { getExecutionEnvironment, getOtelCorrelationTags } from '../utils';
import { AggregatedMetricKind, Metric } from './enums';
import { AggregatedMetricsSink, MetricLabels } from './types';

import type { DependencyMetricsOptions } from './types';
import type { ExternalDependency } from '@factory/common/shared';

export { METRICS_PREFIX } from '../constants';

/**
 * Metrics manager that records metrics and exports them to Axiom.
 *
 * To add a new metric, follow the steps below:
 *
 * 1. Define a new metric in the 'Metric' enum.
 * 2. Use 'addToCounter', 'setGauge', or 'recordHistogram' to update the metric.
 * 3. Visualize the metric in Axiom by querying the name from Step #1.
 *
 */
export class Metrics {
  private static aggregatedSink: AggregatedMetricsSink | null = null;

  /**
   * Register (or clear) the in-process aggregation sink. While a sink is set,
   * every emission is fed to it in addition to the legacy per-event path, and
   * legacy emissions are stamped with `metricsAggregated: true` so the ingest
   * pipeline can drop its per-event OTel export leg without double counting.
   * The Axiom leg is unaffected.
   */
  public static setAggregatedSink(sink: AggregatedMetricsSink | null): void {
    Metrics.aggregatedSink = sink;
  }

  static addLog(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: LogOptions
  ) {
    Metrics.emit(AggregatedMetricKind.Counter, metric, value, labels, options);
  }

  private static emit(
    kind: AggregatedMetricKind,
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: LogOptions
  ): void {
    const requestStore = getRequestStore();
    let resolvedLabels = labels ?? {};
    if (
      requestStore?.clientType ||
      requestStore?.sdkLanguage ||
      requestStore?.sdkVersion ||
      requestStore?.factoryTier
    ) {
      resolvedLabels = { ...resolvedLabels };
      if (requestStore.clientType) {
        resolvedLabels.clientType = requestStore.clientType;
      }
      // Unlike client attribution, a caller's own tier label is kept.
      if (
        requestStore.factoryTier &&
        resolvedLabels.factoryTier === undefined
      ) {
        resolvedLabels.factoryTier = requestStore.factoryTier;
      }
      if (requestStore.sdkLanguage) {
        resolvedLabels.sdkLanguage = requestStore.sdkLanguage;
      }
      if (requestStore.sdkVersion) {
        resolvedLabels.sdkVersion = requestStore.sdkVersion;
      }
    }
    const sink = Metrics.aggregatedSink;
    if (sink) {
      try {
        sink.record(kind, metric, value, resolvedLabels);
      } catch {
        // The sink must never break metric emission; swallow and continue.
        // No logging here: log paths could re-enter this facade.
      }
    }

    const legacyLabels: MetricLabels = sink
      ? { ...resolvedLabels, metricsAggregated: true }
      : resolvedLabels;

    if (getExecutionEnvironment() === ExecutionEnvironment.CLIENT) {
      const traceTags = getOtelCorrelationTags(options?.traceContext);
      const correlatedLabels =
        Object.keys(traceTags).length > 0
          ? {
              ...legacyLabels,
              tags: { ...legacyLabels.tags, ...traceTags },
            }
          : legacyLabels;
      TelemetryClient.addMetric_INTERNAL_USE_ONLY(
        metric,
        value,
        correlatedLabels
      );
    } else {
      // eslint-disable-next-line factory/structured-logging
      logInfo(
        `${METRICS_PREFIX}${metric}]`,
        {
          ...legacyLabels,
          metric,
          value,
        },
        options
      );
    }
  }

  public static addToCounter(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: LogOptions
  ): void {
    Metrics.emit(AggregatedMetricKind.Counter, metric, value, labels, options);
  }

  public static setGauge(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: LogOptions
  ): void {
    Metrics.emit(AggregatedMetricKind.Gauge, metric, value, labels, options);
  }

  public static recordHistogram(
    name: string,
    value: number,
    labels?: MetricLabels,
    options?: LogOptions
  ): void {
    Metrics.emit(AggregatedMetricKind.Histogram, name, value, labels, options);
  }
}

/** Shared HTTP/dependency status-code classification and latency recording. */
function recordStatusMetrics(
  metrics: { latency: Metric; error: Metric; success: Metric },
  code: number,
  latency: number,
  metricLabels: MetricLabels = {},
  recorder: Pick<typeof Metrics, 'recordHistogram' | 'addToCounter'> = Metrics
): void {
  const statusCode = code || 500;
  const labels = {
    status: statusCode.toString(),
    error: statusCode > 399 ? 'true' : 'false',
    ...metricLabels,
  };
  recorder.recordHistogram(metrics.latency, latency, labels);
  if (statusCode >= 400) {
    recorder.addToCounter(metrics.error, 1, labels);
  } else if (statusCode >= 200 && statusCode <= 299) {
    recorder.addToCounter(metrics.success, 1, labels);
  }
}

/** Shared dependency timing owner; records metadata without reading response bodies. */
export async function runWithDependencyMetrics<T>(
  fn: () => Promise<T>,
  dependency: ExternalDependency,
  options?: DependencyMetricsOptions<T>
): Promise<T> {
  const startTime = performance.now();
  const labels = { ...options?.labels, deps: dependency };
  Metrics.addToCounter(Metric.DEPENDENCY_REQUEST_COUNT, 1, labels);
  let statusCode = 500;
  try {
    const value = await fn();
    statusCode = options?.responseStatus?.(value) ?? 200;
    return value;
  } catch (error) {
    statusCode = options?.errorStatus?.(error) ?? 500;
    throw error;
  } finally {
    recordStatusMetrics(
      {
        latency: Metric.DEPENDENCY_REQUEST_LATENCY,
        error: Metric.DEPENDENCY_REQUEST_ERROR,
        success: Metric.DEPENDENCY_REQUEST_SUCCESS,
      },
      statusCode,
      performance.now() - startTime,
      labels
    );
  }
}
