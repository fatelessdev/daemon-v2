import type {
  DroidAttributes,
  DroidLogInput,
  DroidMetricInput,
  DroidObservability,
  DroidSerializedError,
  DroidSinkFailureOptions,
  DroidTraceContextCarrier,
} from './types';

export type * from './types';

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
