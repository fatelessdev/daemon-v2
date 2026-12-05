import {
  DelegatingMetricExporter,
  withRewrittenDatapointAttributes,
} from '@factory/logging/node';
import { SpanAttribute } from '@factory/logging/tracing';

import { parseDatapointResourceAttributes } from '@/telemetry/customer/customerResourceAttributes';
import {
  isAggregateGranularity,
  stripAggregateModeAttributes,
} from '@/telemetry/customer/granularity';

import type { TelemetrySettings } from '@factory/common/settings';
import type { Attributes } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type { Resource } from '@opentelemetry/resources';
import type {
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

/**
 * Runtime-owned keys the operator cannot set through `OTEL_RESOURCE_ATTRIBUTES`.
 * Machine type is resource-only; the others state whose activity a datapoint
 * reports, and only the runtime enricher may write them.
 * Dropped outright rather than merged underneath,
 * because the enricher's stamps are absent exactly when its auth lookup
 * failed — the one moment a spoofed pair would otherwise win the merge.
 */
const RESERVED_RUNTIME_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  'user.id',
  'user.email',
  'organization.id',
  'session.id',
  'parent_session.id',
  SpanAttribute.FACTORY_MACHINE_TYPE,
]);

/**
 * Metric exporter wrapper that re-stamps the export batch with the merged
 * customer resource (see `buildCustomerResource`) and spreads
 * `OTEL_RESOURCE_ATTRIBUTES` onto every datapoint. Wrap only the
 * customer-bound exporter chain; the Factory-bound one must keep the CLI's own
 * resource, and both are handed the same `ResourceMetrics` object, so the
 * override works on a copy.
 *
 * The datapoint spread lives here, below the fan-out, rather than in the
 * shared enricher above it: the variable is the operator tagging their own
 * telemetry, so it is bound for their collector and no other.
 */
export class CustomerResourceMetricExporter extends DelegatingMetricExporter {
  private readonly resource: Resource;

  private readonly managedTelemetry: TelemetrySettings | undefined;

  private readonly resourceAttributes: Record<string, string>;

  /**
   * @param options.managedTelemetry Org-managed telemetry settings, for the
   * aggregate-granularity strip on the merged datapoint attributes.
   */
  constructor(
    delegate: PushMetricExporter,
    resource: Resource,
    options?: { managedTelemetry?: TelemetrySettings }
  ) {
    super(delegate);
    this.resource = resource;
    this.managedTelemetry = options?.managedTelemetry;
    this.resourceAttributes = Object.fromEntries(
      Object.entries(parseDatapointResourceAttributes()).filter(
        ([key]) => !RESERVED_RUNTIME_ATTRIBUTE_KEYS.has(key)
      )
    );
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void {
    this.delegate.export(
      this.withResourceAttributes({ ...metrics, resource: this.resource }),
      resultCallback
    );
  }

  private withResourceAttributes(metrics: ResourceMetrics): ResourceMetrics {
    const operatorAttributes = this.resourceAttributes;
    if (Object.keys(operatorAttributes).length === 0) return metrics;

    const isAggregateMode = isAggregateGranularity(this.managedTelemetry);
    return withRewrittenDatapointAttributes(metrics, (attributes) => {
      // Operator pairs go underneath the enricher's stamps, and the reserved
      // identity keys never survived the constructor, so a datapoint's
      // identity comes from the runtime on every path.
      const merged: Attributes = { ...operatorAttributes, ...attributes };
      if (isAggregateMode) stripAggregateModeAttributes(merged);
      return merged;
    });
  }
}
