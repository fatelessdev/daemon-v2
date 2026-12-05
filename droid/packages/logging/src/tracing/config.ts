const HEX_TRACE_ID_PATTERN = /^[a-f0-9]{32}$/i;
const SAMPLED_TRACE_FRACTION = 0.1;

/**
 * Returns BatchSpanProcessor config.
 * Uses production-grade batching (5s delay, 128 batch size) in all environments
 * to avoid overwhelming the OTEL endpoint with too many requests while keeping
 * individual payloads small enough for Axiom to accept reliably.
 */
export function getBatchSpanProcessorConfig(): {
  scheduledDelayMillis: number;
  maxExportBatchSize: number;
} {
  return {
    scheduledDelayMillis: 5000,
    maxExportBatchSize: 128,
  };
}

/**
 * Whether a trace is in the cohort that keeps routine high-volume spans: the
 * tenth of traces whose id starts with eight hex digits no greater than
 * `19999999`. Every service decides from the trace id alone, so the spans
 * each one samples by this cohort are kept for the same traces; each caller
 * still applies its own export filters. An id that is not 32 hex digits is
 * kept.
 */
export function isTraceSampled(traceId: string): boolean {
  if (!HEX_TRACE_ID_PATTERN.test(traceId)) return true;
  return (
    parseInt(traceId.slice(0, 8), 16) < 0x1_0000_0000 * SAMPLED_TRACE_FRACTION
  );
}
