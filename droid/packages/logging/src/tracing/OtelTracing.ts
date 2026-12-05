/**
 * Static class for OTEL tracing operations
 * Provides a clean, callback-based API for automatic span lifecycle management
 *
 * @example
 * // Initialize once at app startup
 * OtelTracing.initialize(OtelClient);
 *
 * // Use trace() with automatic cleanup (supports sync and async)
 * await OtelTracing.trace('operation', async (span) => {
 *   span.addEvent('start');
 *   await doWork();
 * }, { 'key': 'value' });
 */

import {
  createContextKey,
  trace,
  context as otelContext,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanStatusCode,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

import { TraceContextMeta } from '@factory/droid-sdk-core/protocol/shared';
import { toError } from '@factory/utils/errors';
import { getOmittedMessage, scrubError } from '@factory/utils/secretScrubber';

import {
  SpanAttribute,
  SpanName,
  type ComputerListPhase,
  type ComputerReadPhase,
  type DaemonRpcPhase,
  type SessionLoadPhase,
} from './enums';

import type { BaseOtelTracingClient } from './BaseOtelTracingClient';
import type {
  LlmProxyPhaseOptions,
  RecordCompletedSpanOptions,
  TraceOptions,
} from './types';
import type { Span, Context, Attributes, Link } from '@opentelemetry/api';

// Use a dedicated propagator instance instead of relying on global propagator
const w3cPropagator = new W3CTraceContextPropagator();

// Process-local context key for ambient span attributes set via
// `OtelTracing.runWithAmbientAttributes`. Kept separate from W3C baggage so
// inbound `baggage` headers on HTTP requests cannot pollute span attributes.
const AMBIENT_ATTRIBUTES_CONTEXT_KEY = createContextKey(
  'factory.otel.ambient_attributes'
);

// Store the client on globalThis so it survives webpack module duplication.
// In Next.js, each route bundle gets its own copy of module-level statics,
// so instrumentation.ts setting a static field only affects one copy.
// globalThis is shared across all bundles in the same Node.js process.
const GLOBAL_KEY = '__factoryOtelTracingClient';

declare global {
  // eslint-disable-next-line no-var, vars-on-top -- var required for globalThis augmentation
  var __factoryOtelTracingClient: BaseOtelTracingClient | undefined;
}

function getGlobalClient(): BaseOtelTracingClient | null {
  return globalThis[GLOBAL_KEY] ?? null;
}

function setGlobalClient(client: BaseOtelTracingClient): void {
  globalThis[GLOBAL_KEY] = client;
}

export class OtelTracing {
  /**
   * Initialize the OTEL tracing client
   * Should be called once at application startup
   */
  static initialize(client: BaseOtelTracingClient): void {
    setGlobalClient(client);
  }

  /**
   * Check if OTEL tracing is enabled and initialized
   */
  static isEnabled(): boolean {
    return getGlobalClient()?.isEnabled() ?? false;
  }

  /**
   * Flush buffered spans on the active client. Bounded by the caller
   * (shutdown budgets, post-milestone timers); resolves immediately when
   * tracing is uninitialized.
   */
  static async forceFlush(): Promise<void> {
    await getGlobalClient()?.forceFlush();
  }

  /**
   * Inject trace context into a carrier object for propagation
   * Used to propagate trace context across service boundaries (e.g., WebSocket messages)
   *
   * Baggage (set via {@link OtelTracing.runWithAmbientAttributes}) is
   * intentionally NOT injected — only `traceparent` / `tracestate` go
   * on the wire. This keeps internal dimensions like
   * `factory.user.id` / `factory.org.id` / `factory.computer.id`
   * process-local: outbound HTTP calls (E2B, Orb, WorkOS, OpenAI, ...)
   * never see them in headers.
   *
   * @param carrier - Object to inject trace context into (will be mutated)
   * @param ctx - Context to inject from. REQUIRED. Pass the `spanContext`
   *   parameter from the enclosing `OtelTracing.trace(name, (span, ctx) => ...)`
   *   callback when possible — that is bulletproof across awaits. If you
   *   really want the ambient active context (only safe synchronously),
   *   pass `OtelTracing.getCurrentContext()` explicitly so the choice is
   *   visible in code.
   * @returns The carrier with injected trace context (traceparent, tracestate headers)
   */
  static injectContext<T extends TraceContextMeta>(
    carrier: T,
    ctx: Context
  ): T {
    w3cPropagator.inject(ctx, carrier, {
      set: (c: Record<string, unknown>, key: string, value: string) => {
        c[key] = value;
      },
    });
    return carrier;
  }

  /**
   * Extract trace context from a carrier object (e.g., incoming request _meta)
   * Used to receive trace context from upstream services for distributed tracing
   *
   * @param carrier - Object containing W3C trace context headers (traceparent, tracestate)
   * @returns The extracted Context, or undefined if no valid trace context found
   */
  static extractContext<T extends TraceContextMeta>(
    carrier?: T
  ): Context | undefined {
    if (!carrier?.traceparent) {
      return undefined;
    }
    return w3cPropagator.extract(otelContext.active(), carrier, {
      get: (c: Record<string, string | undefined>, key: string) => c[key],
      keys: (c: Record<string, string | undefined>) => Object.keys(c),
    });
  }

  /**
   * Get the current active context.
   * Useful for capturing context before async operations that may lose context.
   */
  static getCurrentContext(): Context {
    return otelContext.active();
  }

  /**
   * Stamp attributes onto the currently active span, if any. No-op when
   * OTEL is disabled or no span is active (e.g. middleware running
   * outside an instrumented request). Use this for cross-cutting
   * dimensions (auth principal, route params) that should appear on
   * every span emitted during a request.
   */
  static setActiveSpanAttributes(attributes: Attributes): void {
    const span = trace.getActiveSpan();
    if (!span) return;
    span.setAttributes(attributes);
  }

  /**
   * Run `fn` with a set of ambient span attributes attached to a process-local
   * OTel context key. Every span subsequently created via
   * {@link OtelTracing.trace} or {@link OtelTracing.recordCompletedSpan} inside
   * `fn` (or its async descendants) automatically inherits these attributes —
   * so e.g. stamping `factory.org.id` once at the API middleware boundary
   * makes it queryable on every child span without each handler re-stamping
   * it.
   *
   * Explicit attributes passed to `trace()` / `recordCompletedSpan()` win on
   * key collision.
   *
   * Stored on a private context key rather than W3C baggage so inbound
   * `baggage` headers cannot inject untrusted attributes and local ambient
   * attributes never leak across service boundaries.
   */
  static runWithAmbientAttributes<T>(
    attributes: Attributes,
    fn: () => Promise<T>
  ): Promise<T> {
    // Stamp the currently-active span too (typically the auto-
    // instrumented HTTP server span) so the request's root span
    // carries the dimensions even though OTel auto-instrumentation
    // doesn't read our process-local context key on its own.
    OtelTracing.setActiveSpanAttributes(attributes);

    const ctx = otelContext.active();
    const existing = OtelTracing.getAmbientAttributes(ctx);
    const next: Record<string, string> = { ...existing };
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined || value === null) continue;
      next[key] = String(value);
    }
    const newCtx = ctx.setValue(AMBIENT_ATTRIBUTES_CONTEXT_KEY, next);
    return otelContext.with(newCtx, fn);
  }

  /**
   * Read process-local ambient attributes from `ctx` and return them as a flat
   * string map suitable for span creation. Returns an empty object if none are
   * set.
   */
  private static getAmbientAttributes(ctx: Context): Record<string, string> {
    const raw = ctx.getValue(AMBIENT_ATTRIBUTES_CONTEXT_KEY);
    if (!raw || typeof raw !== 'object') return {};
    const attrs: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') {
        attrs[key] = value;
      }
    }
    return attrs;
  }

  /**
   * Run a function within a specific context without creating a new span.
   * Useful for propagating trace context across service boundaries where the
   * callee creates its own spans that should be children of the caller's span.
   *
   * @param context - The context to run within (e.g., from extractContext)
   * @param fn - The function to execute within the context
   * @returns The result of the function
   */
  static runInContext<T>(
    context: Context | undefined,
    fn: () => T | Promise<T>
  ): T | Promise<T> {
    if (!context) {
      return fn();
    }
    return otelContext.with(context, fn);
  }

  /**
   * Starts a live span on the process client, or null when tracing is not
   * initialized. The caller owns ending it; prefer trace(), which ends the
   * span with its callback, unless the caller's own lifecycle must end it.
   */
  static startSpan(
    name: SpanName,
    {
      parentContext,
      attributes,
      startTime,
      links,
    }: Pick<
      TraceOptions,
      'parentContext' | 'attributes' | 'startTime' | 'links'
    >
  ): Span | null {
    const client = getGlobalClient();
    if (!client) return null;
    return (
      (startTime === undefined && links === undefined
        ? client.startSpan(name, parentContext, attributes)
        : client.startSpan(name, parentContext, attributes, {
            ...(startTime !== undefined ? { startTime } : {}),
            ...(links !== undefined ? { links } : {}),
          })) ?? null
    );
  }

  /**
   * Run a function within a span context (supports both sync and async)
   * The span will be automatically ended when the function completes
   * Errors are caught, recorded to span, and rethrown. An error whose message
   * telemetry omits (`getOmittedMessage`) is recorded as a log record renders
   * it: its type and frames, with the replacement as its message
   *
   * The callback receives the span and its context. Use the context for nested
   * traces in browsers where async context propagation doesn't work.
   *
   * @example
   * // Basic usage
   * const result = await OtelTracing.trace('operation', async (span) => {
   *   span.addEvent('start');
   *   return await doWork();
   * });
   *
   * // With attributes
   * await OtelTracing.trace('operation', fn, { attributes: { key: 'value' } });
   *
   * // Nested traces in browser (use context for child spans after awaits)
   * await OtelTracing.trace('parent', async (span, ctx) => {
   *   await someAsync();
   *   await OtelTracing.trace('child', fn, { parentContext: ctx });
   * });
   */
  // Overload for sync callback
  static trace<T>(
    name: SpanName,
    fn: (span: Span, context: Context) => T,
    options?: TraceOptions
  ): T;

  // Overload for async callback
  // eslint-disable-next-line no-dupe-class-members
  static trace<T>(
    name: SpanName,
    fn: (span: Span, context: Context) => Promise<T>,
    options?: TraceOptions
  ): Promise<T>;

  // Implementation
  // eslint-disable-next-line no-dupe-class-members
  static trace<T>(
    name: SpanName,
    fn: (span: Span, context: Context) => T | Promise<T>,
    options?: TraceOptions
  ): T | Promise<T> {
    const {
      attributes,
      parentContext,
      startTime,
      clock,
      sanitizeErrors,
      isExpectedError,
      links,
    } = options ?? {};
    // Get the parent context BEFORE creating the span so nested traces inherit correctly
    const activeContext = parentContext ?? otelContext.active();
    // Merge ambient attributes from baggage so dimensions stamped via
    // `runWithAmbientAttributes` (factory.org.id, factory.computer.id,
    // etc.) automatically appear on every child span. Explicit per-call
    // attributes win on key collision.
    const ambient = OtelTracing.getAmbientAttributes(activeContext);
    const mergedAttributes =
      Object.keys(ambient).length === 0
        ? attributes
        : { ...ambient, ...(attributes ?? {}) };
    const span = OtelTracing.startSpan(name, {
      parentContext: activeContext,
      attributes: mergedAttributes,
      startTime: startTime ?? clock?.(),
      ...(links !== undefined ? { links } : {}),
    });
    if (!span) {
      // Without a span the callback still runs inside the parent it was
      // given, so logs inside it keep the caller's trace id.
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- partial dummy span for when OTEL is disabled; full Span interface cannot be implemented without the SDK
      const dummySpan = {
        addEvent: () => {},
        setAttributes: () => {},
        setStatus: () => {},
        recordException: () => {},
      } as unknown as Span;
      return otelContext.with(activeContext, () =>
        fn(dummySpan, activeContext)
      );
    }

    // Create context with span and run callback within it
    // This ensures context.active() returns the span's context inside the callback
    const spanContext = trace.setSpan(activeContext, span);

    const finishSpan = (error?: unknown) => {
      try {
        if (error && !isExpectedError?.(error)) {
          // Mark the span failed before the fallible conversion below: when
          // that conversion throws, the exported span must still read as an
          // error, not as an unset one indistinguishable from success.
          span.setStatus({ code: SpanStatusCode.ERROR });
          if (!sanitizeErrors) {
            const caught = toError(error);
            // A span omits the same message a log record does.
            const err =
              getOmittedMessage(caught) === undefined
                ? caught
                : scrubError(caught, { redactTelemetryContent: true });
            span.recordException(err);
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: err.message,
            });
          }
        }
      } catch {
        // Recording an error can itself throw (toError stringifies the
        // value, scrubError reads its getters). That failure must never
        // replace the callback's error or leave the span unended: the span
        // is already marked failed above, and the caller rethrows its own
        // error once the span ends below.
      } finally {
        span.end(clock?.());
      }
    };

    // Execute the function within the span context
    // For async functions, we wrap in an async IIFE to keep context throughout
    return otelContext.with(spanContext, () => {
      try {
        // Pass spanContext to callback so it can be used for nested traces
        const result = fn(span, spanContext);

        // Check if result is a Promise
        if (result instanceof Promise) {
          // Return a new promise that handles completion within the context
          return result
            .then((value) => {
              finishSpan();
              return value;
            })
            .catch((error) => {
              finishSpan(error);
              throw error;
            });
        }

        // Sync result
        finishSpan();
        return result;
      } catch (error) {
        // Sync error
        finishSpan(error);
        throw error;
      }
    });
  }

  /**
   * A link to the active span, for spans that start their own trace but
   * should stay navigable from the work that produced them.
   */
  static getActiveSpanLink(): Link | undefined {
    const spanContext = trace.getSpanContext(otelContext.active());
    if (spanContext === undefined || !isSpanContextValid(spanContext)) {
      return undefined;
    }
    return { context: spanContext };
  }

  /**
   * Records a span for work that already finished, using explicit start and
   * end times. Returns the span's context so callers can attach backdated
   * children, or undefined when tracing is not initialized.
   */
  static recordCompletedSpan(
    name: SpanName,
    options: RecordCompletedSpanOptions
  ): Context | undefined {
    const client = getGlobalClient();
    if (!client) return undefined;
    const parentContext = options.newTrace
      ? ROOT_CONTEXT
      : (options.parentContext ?? otelContext.active());
    // Ambient attributes come from the caller's context even for a new
    // trace, whose root parent carries no baggage; explicit ones win.
    const attributes = {
      ...OtelTracing.getAmbientAttributes(
        options.newTrace
          ? otelContext.active()
          : (options.parentContext ?? otelContext.active())
      ),
      ...options.attributes,
    };
    const span = client.startSpan(name, parentContext, attributes, {
      startTime: options.startTime,
      ...(options.links !== undefined ? { links: options.links } : {}),
    });
    if (!span) return undefined;
    if (options.error) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(options.endTime);
    return trace.setSpan(parentContext, span);
  }

  /** Runs `step` as one `daemon.rpc.phase`; see `recordPhase`. */
  static traceDaemonRpcPhase<T>(
    phase: DaemonRpcPhase,
    step: () => T,
    link?: Link
  ): T {
    return OtelTracing.recordPhase(
      SpanName.DAEMON_RPC_PHASE,
      SpanAttribute.FACTORY_DAEMON_RPC_PHASE,
      phase,
      step,
      link
    );
  }

  /** Runs `step` as one `cli.session_load.phase`; see `recordPhase`. */
  static traceSessionLoadPhase<T>(phase: SessionLoadPhase, step: () => T): T {
    return OtelTracing.recordPhase(
      SpanName.CLI_SESSION_LOAD_PHASE,
      SpanAttribute.FACTORY_CLI_SESSION_LOAD_PHASE,
      phase,
      step
    );
  }

  /**
   * Runs `step` as one phase under the active span, and returns exactly what
   * `step` returned. A `Promise` is handed back itself and the phase ends
   * when it settles; any other value ends the phase at once. A throw or a
   * rejection sets the phase's error status and nothing else. With tracing
   * off or no active span the step runs unrecorded.
   *
   * Unlike `trace`, which chains `.then().catch()` onto a promise only when
   * it starts a span, this hands back the step's own promise, so a caller's
   * microtask timing is the same with tracing on and off. The phase span is
   * never the active span, so whatever the step records keeps the waiting
   * request's span as its parent, and a phase has no children.
   */
  private static recordPhase<T>(
    name: SpanName,
    attribute: SpanAttribute,
    phase: DaemonRpcPhase | SessionLoadPhase,
    step: () => T,
    link?: Link
  ): T {
    const parentContext = otelContext.active();
    const span =
      trace.getSpan(parentContext) &&
      OtelTracing.startSpan(name, {
        parentContext,
        attributes: { [attribute]: phase },
        ...(link !== undefined ? { links: [link] } : {}),
      });
    if (!span) return step();
    const failed = () => {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    };
    let result: T;
    try {
      result = step();
    } catch (error) {
      failed();
      throw error;
    }
    if (result instanceof Promise) {
      void result.then(() => span.end(), failed);
    } else {
      span.end();
    }
    return result;
  }

  /** Runs one bounded, content-free phase inside an LLM proxy request. */
  static async traceLlmProxyPhase<T>(
    options: LlmProxyPhaseOptions,
    request: () => Promise<T>
  ): Promise<T> {
    return await OtelTracing.trace(SpanName.LLM_PROXY_PHASE, request, {
      ...options,
      sanitizeErrors: true,
      attributes: {
        [SpanAttribute.FACTORY_LLM_PROXY_PHASE]: options.phase,
        ...options.attributes,
      },
    });
  }

  /**
   * Runs one content-free phase of listing computers. `run` stamps the counts
   * it observes on the span it receives.
   */
  static traceComputerListPhase<T>(
    phase: ComputerListPhase,
    run: (span: Span) => T
  ): T {
    return OtelTracing.trace(SpanName.COMPUTER_LIST_PHASE, run, {
      sanitizeErrors: true,
      attributes: { [SpanAttribute.FACTORY_COMPUTER_LIST_PHASE]: phase },
    });
  }

  /** Runs one content-free phase of reading one computer for a caller. */
  static traceComputerReadPhase<T>(phase: ComputerReadPhase, run: () => T): T {
    return OtelTracing.trace(SpanName.COMPUTER_READ_PHASE, run, {
      sanitizeErrors: true,
      attributes: { [SpanAttribute.FACTORY_COMPUTER_READ_PHASE]: phase },
    });
  }

  /** Records a completed callback-observed LLM proxy phase. */
  static recordLlmProxyPhase(options: LlmProxyPhaseOptions): void {
    OtelTracing.trace(SpanName.LLM_PROXY_PHASE, () => undefined, {
      ...options,
      sanitizeErrors: true,
      attributes: {
        [SpanAttribute.FACTORY_LLM_PROXY_PHASE]: options.phase,
        ...options.attributes,
      },
    });
  }
}
