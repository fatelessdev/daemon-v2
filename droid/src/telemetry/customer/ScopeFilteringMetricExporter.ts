/**
 * Metric exporter wrapper that withholds whole instrumentation scopes from its
 * delegate.
 *
 * One MeterProvider feeds both legs through `FanOutExporter`, so a scope is
 * created once and offered to every exporter. This is what makes the two legs
 * carry different instrument sets: Factory's leg never sees the `gen_ai.*`
 * scope, and under the `genai` format the customer's leg receives that scope
 * instead of the `droid.*` mirror.
 *
 * Both legs are handed the same `ResourceMetrics` object, so the filtered
 * batch is a shallow rebuild rather than a mutation.
 */

import { ExportResultCode } from '@opentelemetry/core';

import { DelegatingMetricExporter } from '@/telemetry/customer/DelegatingMetricExporter';

import type { ExportResult } from '@opentelemetry/core';
import type {
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

export class ScopeFilteringMetricExporter extends DelegatingMetricExporter {
  private readonly excludedScopeNames: ReadonlySet<string>;

  constructor(
    delegate: PushMetricExporter,
    excludedScopeNames: readonly string[]
  ) {
    super(delegate);
    this.excludedScopeNames = new Set(excludedScopeNames);
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void {
    const scopeMetrics = metrics.scopeMetrics.filter(
      (entry) => !this.excludedScopeNames.has(entry.scope.name)
    );
    // OTLP exporters serialize and POST even an empty batch, so when nothing
    // survives the filter this answers success itself rather than delegating:
    // a leg whose scopes all belong to the other leg would otherwise send an
    // empty /v1/metrics request on every collection interval.
    if (scopeMetrics.length === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    this.delegate.export({ ...metrics, scopeMetrics }, resultCallback);
  }
}
