export type DroidAttributeValue = string | number | boolean | null;

export type DroidAttributes = Record<string, DroidAttributeValue>;

export interface DroidSerializedError {
  name?: string;
  message: string;
  code?: string;
}

export interface DroidLogEvent {
  level: 'debug' | 'info' | 'warn' | 'error';
  name: string;
  message: string;
  attributes?: DroidAttributes;
  error?: DroidSerializedError;
}

export interface DroidLogger {
  log(event: DroidLogEvent): void;
}

export interface DroidMetricEvent {
  name: string;
  kind: 'counter' | 'histogram';
  value: number;
  unit: '1' | 'ms';
  attributes?: DroidAttributes;
}

export interface DroidMetricSink {
  record(event: DroidMetricEvent): void;
}

export interface DroidTraceContextCarrier {
  traceparent?: string;
  tracestate?: string;
}

export interface DroidTraceContextProvider {
  inject(carrier: DroidTraceContextCarrier): void;
}

export interface DroidObservability {
  logger?: DroidLogger;
  metrics?: DroidMetricSink;
  tracing?: DroidTraceContextProvider;
}

export interface DroidSinkFailureOptions {
  onError?: (error: unknown) => void;
}

export type DroidLogInput = Omit<DroidLogEvent, 'attributes' | 'error'> & {
  attributes?: Record<string, unknown>;
  error?: unknown;
};

export type DroidMetricInput = Omit<DroidMetricEvent, 'attributes'> & {
  attributes?: Record<string, unknown>;
};

export function sanitizeAttributes(
  attributes: Record<string, unknown> | undefined
): DroidAttributes | undefined {
  if (attributes === undefined) {
    return undefined;
  }

  const sanitized: DroidAttributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      sanitized[key] = value;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function serializeError(error: unknown): DroidSerializedError {
  if (error instanceof Error) {
    const code =
      'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    return {
      name: error.name || undefined,
      message: error.message,
      ...(code !== undefined && { code }),
    };
  }

  return { message: String(error) };
}

function handleSinkFailure(
  error: unknown,
  options: DroidSinkFailureOptions | undefined
): void {
  try {
    options?.onError?.(error);
  } catch {
    // Observability sink failure reporting is also best-effort.
  }
}

export function emitDroidLog(
  observability: DroidObservability | undefined,
  event: DroidLogInput,
  options?: DroidSinkFailureOptions
): boolean {
  const sink = observability?.logger;
  if (!sink) {
    return false;
  }

  try {
    sink.log({
      level: event.level,
      name: event.name,
      message: event.message,
      attributes: sanitizeAttributes(event.attributes),
      ...(event.error !== undefined && {
        error: serializeError(event.error),
      }),
    });
    return true;
  } catch (error) {
    handleSinkFailure(error, options);
    return false;
  }
}

export function recordDroidMetric(
  observability: DroidObservability | undefined,
  event: DroidMetricInput,
  options?: DroidSinkFailureOptions
): boolean {
  const sink = observability?.metrics;
  if (!sink) {
    return false;
  }

  try {
    sink.record({
      name: event.name,
      kind: event.kind,
      value: event.value,
      unit: event.unit,
      attributes: sanitizeAttributes(event.attributes),
    });
    return true;
  } catch (error) {
    handleSinkFailure(error, options);
    return false;
  }
}

export function injectDroidTraceContext(
  observability: DroidObservability | undefined,
  carrier: DroidTraceContextCarrier,
  options?: DroidSinkFailureOptions
): boolean {
  const sink = observability?.tracing;
  if (!sink) {
    return false;
  }

  try {
    sink.inject(carrier);
    return true;
  } catch (error) {
    handleSinkFailure(error, options);
    return false;
  }
}
