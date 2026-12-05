import {
  AggregationTemporality,
  AggregationType,
  DataPointType,
} from '@opentelemetry/sdk-metrics';

import type { Attributes } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type {
  AggregationOption,
  DataPoint,
  InstrumentType,
  MetricData,
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

/**
 * Forwarded `selectAggregation`, shared with the exporters that wrap a
 * delegate without extending this class, so the fallback cannot drift between
 * them.
 */
export function delegateSelectAggregation(
  delegate: PushMetricExporter | undefined,
  instrumentType: InstrumentType
): AggregationOption {
  return (
    delegate?.selectAggregation?.(instrumentType) ?? {
      type: AggregationType.DEFAULT,
    }
  );
}

/** Forwarded `selectAggregationTemporality`; see {@link delegateSelectAggregation}. */
export function delegateSelectAggregationTemporality(
  delegate: PushMetricExporter | undefined,
  instrumentType: InstrumentType
): AggregationTemporality {
  return (
    delegate?.selectAggregationTemporality?.(instrumentType) ??
    AggregationTemporality.CUMULATIVE
  );
}

/**
 * A copy of `metrics` whose every datapoint carries the attributes `rewrite`
 * returns for it.
 *
 * Copied down to the datapoint rather than mutated: the fan-out hands the
 * same `ResourceMetrics` object to both legs, so a wrapper that stamped in
 * place would rewrite the other leg's batch too.
 */
export function withRewrittenDatapointAttributes(
  metrics: ResourceMetrics,
  rewrite: (attributes: Attributes) => Attributes
): ResourceMetrics {
  // Generic so the copy keeps the metric's own type, which ties its
  // datapoints to their descriptor.
  const withRewrittenPoints = <
    M extends { dataPoints: readonly DataPoint<unknown>[] },
  >(
    metric: M
  ): M => ({
    ...metric,
    dataPoints: metric.dataPoints.map((dataPoint) => ({
      ...dataPoint,
      attributes: rewrite(dataPoint.attributes),
    })),
  });
  const rewriteMetric = (metric: MetricData): MetricData => {
    switch (metric.dataPointType) {
      case DataPointType.HISTOGRAM:
      case DataPointType.EXPONENTIAL_HISTOGRAM:
      case DataPointType.GAUGE:
      case DataPointType.SUM:
        return withRewrittenPoints(metric);
      default: {
        const exhaustive: never = metric;
        return exhaustive;
      }
    }
  };
  return {
    resource: metrics.resource,
    scopeMetrics: metrics.scopeMetrics.map((scopeMetric) => ({
      scope: scopeMetric.scope,
      metrics: scopeMetric.metrics.map(rewriteMetric),
    })),
  };
}

/**
 * Base for a metric exporter that wraps another to filter, gate, or rewrite
 * each batch on its way through: subclasses implement only `export`.
 *
 * The rest of `PushMetricExporter` is forwarded verbatim, and the two
 * aggregation calls are the part that silently changes behavior when it is
 * not. A wrapper that answered the SDK's own default for
 * `selectAggregationTemporality` would switch a DELTA leg to cumulative, so
 * the fallbacks here apply only when the delegate implements neither
 * optional method.
 */
export abstract class DelegatingMetricExporter implements PushMetricExporter {
  protected readonly delegate: PushMetricExporter;

  constructor(delegate: PushMetricExporter) {
    this.delegate = delegate;
  }

  abstract export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void;

  async forceFlush(): Promise<void> {
    await this.delegate.forceFlush();
  }

  selectAggregation(instrumentType: InstrumentType): AggregationOption {
    return delegateSelectAggregation(this.delegate, instrumentType);
  }

  selectAggregationTemporality(
    instrumentType: InstrumentType
  ): AggregationTemporality {
    return delegateSelectAggregationTemporality(this.delegate, instrumentType);
  }

  async shutdown(): Promise<void> {
    await this.delegate.shutdown();
  }
}
