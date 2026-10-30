import { ExportResultCode, type ExportResult } from '@opentelemetry/core';

import { getFactoryTelemetryConsent } from '@/telemetry/consent';
import { DelegatingMetricExporter } from '@/telemetry/customer/DelegatingMetricExporter';
import { FactoryTelemetryConsent } from '@/telemetry/enums';

import type { ResourceMetrics } from '@opentelemetry/sdk-metrics';

/**
 * Factory-bound metric leg decorator: a batch leaves only while telemetry
 * consent is allowed, so a leg built before consent settled, or before a
 * mid-run opt-out, drops what it would have sent. Dropped batches report
 * success so the reader does not retry them.
 */
export class ConsentGatedMetricExporter extends DelegatingMetricExporter {
  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void {
    if (getFactoryTelemetryConsent() !== FactoryTelemetryConsent.Allowed) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    this.delegate.export(metrics, resultCallback);
  }
}
