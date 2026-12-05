import { ExportResultCode, type ExportResult } from '@opentelemetry/core';

import { FactoryTelemetryConsent } from '@factory/common/shared';

import { MetaError } from '../errors';
import { DelegatingMetricExporter } from './DelegatingMetricExporter';

import type {
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

/**
 * Factory-bound metric leg decorator: a batch leaves only while telemetry
 * consent is allowed, so a leg built before consent settled, or before a
 * mid-run opt-out, drops what it would have sent, including the final batch
 * a reader exports while it shuts down. Dropped batches report success so the
 * reader does not retry them.
 */
export class ConsentGatedMetricExporter extends DelegatingMetricExporter {
  private readonly getConsent: () => FactoryTelemetryConsent;

  constructor(
    delegate: PushMetricExporter,
    getConsent: () => FactoryTelemetryConsent
  ) {
    super(delegate);
    this.getConsent = getConsent;
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void {
    if (this.getConsent() !== FactoryTelemetryConsent.Allowed) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    this.delegate.export(metrics, resultCallback);
  }
}

/**
 * Wraps a Factory-bound OTLP leg's header resolver so consent is checked
 * before every request. The OTLP transport resolves headers again for each
 * retry, so a batch admitted while consent allowed it is not sent once
 * consent is withdrawn, including during an auth token refresh. Rejecting
 * fails the attempt before anything is sent.
 */
export function withConsentCheckedHeaders(
  getHeaders: () => Promise<Record<string, string>>,
  getConsent: () => FactoryTelemetryConsent
): () => Promise<Record<string, string>> {
  const assertAllowed = () => {
    if (getConsent() !== FactoryTelemetryConsent.Allowed) {
      throw new MetaError('Factory telemetry consent was withdrawn');
    }
  };
  return async () => {
    assertAllowed();
    const headers = await getHeaders();
    assertAllowed();
    return headers;
  };
}
