import { SpanMappingExporter } from '@/telemetry/customer/SpanMappingExporter';

import type { Resource } from '@opentelemetry/resources';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-node';

/**
 * Span exporter wrapper that re-stamps every span with the merged customer
 * resource (see `buildCustomerResource`). The trace provider itself keeps the
 * CLI's own resource, and every processor on it is handed the very same span
 * objects, so the override works on a copy.
 */
export class CustomerResourceSpanExporter extends SpanMappingExporter {
  private readonly resource: Resource;

  constructor(delegate: SpanExporter, resource: Resource) {
    super(delegate);
    this.resource = resource;
  }

  protected mapSpan(span: ReadableSpan): ReadableSpan {
    return SpanMappingExporter.withOverriddenProperty(
      span,
      'resource',
      this.resource
    );
  }
}
