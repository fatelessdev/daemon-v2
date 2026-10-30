import { ExportResultCode, type ExportResult } from '@opentelemetry/core';

import { MetaError } from '@factory/logging/errors';

import { getFactoryTelemetryConsent } from '@/telemetry/consent';
import { FactoryTelemetryConsent } from '@/telemetry/enums';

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

/**
 * Wraps the Factory trace leg's header resolver. The gate above runs before
 * the transport awaits these headers, and an auth token refresh can outlast a
 * mid-run opt-out, so consent is rechecked once they resolve; rejecting
 * fails the batch before it is sent.
 */
export function withConsentCheckedHeaders(
  getHeaders: () => Promise<Record<string, string>>
): () => Promise<Record<string, string>> {
  return async () => {
    const headers = await getHeaders();
    if (getFactoryTelemetryConsent() !== FactoryTelemetryConsent.Allowed) {
      throw new MetaError('Factory telemetry consent was withdrawn');
    }
    return headers;
  };
}
