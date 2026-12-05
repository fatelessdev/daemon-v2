import { ExportResultCode, type ExportResult } from '@opentelemetry/core';

import { FactoryTelemetryConsent } from '@factory/common/shared';

import { getFactoryTelemetryConsent } from '@/telemetry/consent';

import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-node';

/**
 * Factory-bound span leg decorator: a batch leaves only while telemetry
 * consent is allowed, so a mid-run opt-out drops what the leg would have
 * sent. Dropped batches report success so the processor does not retry them.
 */
export class ConsentGatedSpanExporter implements SpanExporter {
  private readonly delegate: SpanExporter;

  constructor(delegate: SpanExporter) {
    this.delegate = delegate;
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void
  ): void {
    if (getFactoryTelemetryConsent() !== FactoryTelemetryConsent.Allowed) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    this.delegate.export(spans, resultCallback);
  }

  async forceFlush(): Promise<void> {
    await this.delegate.forceFlush?.();
  }

  async shutdown(): Promise<void> {
    await this.delegate.shutdown();
  }
}
