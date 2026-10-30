/**
 * Base for the span-exporter decorators that rewrite properties of every
 * span on the way to their delegate (the GenAI projection, the customer
 * resource re-stamp).
 */

import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-node';

export abstract class SpanMappingExporter implements SpanExporter {
  private readonly delegate: SpanExporter;

  constructor(delegate: SpanExporter) {
    this.delegate = delegate;
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void
  ): void {
    this.delegate.export(
      spans.map((span) => this.mapSpan(span)),
      resultCallback
    );
  }

  async forceFlush(): Promise<void> {
    await this.delegate.forceFlush?.();
  }

  async shutdown(): Promise<void> {
    await this.delegate.shutdown();
  }

  /**
   * The span this exporter's delegate should see. Return `span` unchanged when
   * there is nothing to rewrite; otherwise build the copy with
   * {@link withOverriddenProperty} or {@link withOverriddenProperties}.
   */
  protected abstract mapSpan(span: ReadableSpan): ReadableSpan;

  /**
   * A copy of `span` with one property replaced.
   *
   * Every processor on the provider is handed the same span object, so
   * rewriting in place would race the other exporter's read. Delegating to the
   * span through the prototype keeps its accessors and spanContext() intact
   * while overriding only what this exporter is allowed to change.
   */
  protected static withOverriddenProperty<K extends keyof ReadableSpan>(
    span: ReadableSpan,
    key: K,
    value: ReadableSpan[K]
  ): ReadableSpan {
    return Object.create(span, {
      [key]: { value, enumerable: true },
    });
  }

  /**
   * A copy of `span` with several properties replaced, built in one step so a
   * mapper that rewrites three properties produces one object rather than a
   * chain of three that each delegate to the last.
   *
   * An override whose value is `undefined` is skipped, so a mapper can pass an
   * optional override through and keep the span's own value.
   */
  protected static withOverriddenProperties(
    span: ReadableSpan,
    overrides: Partial<ReadableSpan>
  ): ReadableSpan {
    const descriptors: PropertyDescriptorMap = {};
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) continue;
      descriptors[key] = { value, enumerable: true };
    }
    return Object.create(span, descriptors);
  }
}
