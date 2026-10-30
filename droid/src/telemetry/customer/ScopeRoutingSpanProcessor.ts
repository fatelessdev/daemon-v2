/**
 * Span processor decorator that forwards only spans of one instrumentation
 * scope to its delegate. The tracer provider hands every span to every
 * registered processor, so scope pinning is what makes the TEMPORARY legacy
 * rollback switch (removal: FAC-21282) an either/or on the customer leg:
 * the org's collector receives the agent trace or the legacy event spans,
 * whichever its format selects, never both.
 */

import type { Context } from '@opentelemetry/api';
import type {
  ReadableSpan,
  Span,
  SpanProcessor,
} from '@opentelemetry/sdk-trace-node';

export class ScopeRoutingSpanProcessor implements SpanProcessor {
  private readonly delegate: SpanProcessor;

  private readonly scopeName: string;

  constructor(delegate: SpanProcessor, scopeName: string) {
    this.delegate = delegate;
    this.scopeName = scopeName;
  }

  onStart(span: Span, parentContext: Context): void {
    if (span.instrumentationScope.name === this.scopeName) {
      this.delegate.onStart(span, parentContext);
    }
  }

  onEnd(span: ReadableSpan): void {
    if (span.instrumentationScope.name === this.scopeName) {
      this.delegate.onEnd(span);
    }
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown();
  }
}
