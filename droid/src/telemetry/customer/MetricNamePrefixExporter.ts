/**
 * Metric exporter wrapper that prepends a fixed prefix to every metric name
 * in the batch, for organizations whose metrics backend requires a namespace
 * of their own (`telemetry.metricPrefix`).
 *
 * Wrap only the customer-bound leg: Factory's collector keys its dashboards on
 * the unprefixed `droid.*` catalog. Both legs are handed the same
 * `ResourceMetrics` object, so the renamed batch is a copy down to the
 * descriptor rather than a mutation.
 */

import { DelegatingMetricExporter } from '@factory/logging/node';

import type { ExportResult } from '@opentelemetry/core';
import type {
  MetricData,
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

export class MetricNamePrefixExporter extends DelegatingMetricExporter {
  private readonly prefix: string;

  constructor(delegate: PushMetricExporter, prefix: string) {
    super(delegate);
    this.prefix = prefix;
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void {
    this.delegate.export(
      {
        resource: metrics.resource,
        scopeMetrics: metrics.scopeMetrics.map((scopeMetric) => ({
          scope: scopeMetric.scope,
          metrics: scopeMetric.metrics.map((metric) => this.renamed(metric)),
        })),
      },
      resultCallback
    );
  }

  private renamed(metric: MetricData): MetricData {
    return {
      ...metric,
      descriptor: {
        ...metric.descriptor,
        name: `${this.prefix}${metric.descriptor.name}`,
      },
    };
  }
}
