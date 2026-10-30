/**
 * Process-wide entry point for the `gen_ai.*` instruments, mirroring
 * `CustomerMetrics` for the GenAI surface.
 *
 * The instrumentation points in `AgentTelemetry` call these methods
 * unconditionally; this facade is what decides whether anything is recorded.
 * It is initialized from `initCustomerTelemetry` only for an organization
 * whose `telemetry.format` is `genai` and that has a metric leg of its own, so
 * every method is a no-op in the default `legacy` configuration and the agent
 * trace itself stays free of format logic.
 *
 * The meter comes from the client's shared MeterProvider, which
 * `CustomerMetrics.forceFlush`/`shutdown` already flush and shut down; this
 * class only releases its instruments, in {@link GenAiMetrics.reset}.
 */

import { logWarn } from '@factory/logging';

import { GenAiMetricsRecorder } from '@/telemetry/genai/GenAiMetricsRecorder';
import type {
  GenAiInvokeAgent,
  GenAiTimedClientOperation,
  GenAiTokenUsage,
  GenAiToolExecution,
} from '@/telemetry/genai/types';

import type { Meter } from '@opentelemetry/api';

export class GenAiMetrics {
  private static recorder: GenAiMetricsRecorder | null = null;

  /**
   * Starts recording on `meter`. A null meter (the pipeline is disabled) leaves
   * the facade inert, and a second call keeps the first recorder so two
   * initializations cannot create rival instruments on one provider.
   */
  public static initialize(meter: Meter | null): void {
    if (this.recorder || !meter) return;
    try {
      this.recorder = new GenAiMetricsRecorder(meter);
    } catch (error) {
      logWarn('[GenAiMetrics] Failed to create the GenAI instruments', {
        cause: error,
      });
    }
  }

  public static recordTokenUsage(usage: GenAiTokenUsage): void {
    this.run((recorder) => recorder.recordTokenUsage(usage));
  }

  public static recordOperationDuration(
    operation: GenAiTimedClientOperation
  ): void {
    this.run((recorder) => recorder.recordOperationDuration(operation));
  }

  public static recordTimeToFirstChunk(
    operation: GenAiTimedClientOperation
  ): void {
    this.run((recorder) => recorder.recordTimeToFirstChunk(operation));
  }

  public static recordToolDuration(execution: GenAiToolExecution): void {
    this.run((recorder) => recorder.recordToolDuration(execution));
  }

  public static recordInvokeAgent(invocation: GenAiInvokeAgent): void {
    this.run((recorder) => recorder.recordInvokeAgent(invocation));
  }

  /**
   * Releases the instruments. Call after the meter provider has been shut
   * down, so a later initialization builds instruments on a live provider
   * rather than recording into the dead one.
   */
  public static reset(): void {
    this.recorder = null;
  }

  private static run(record: (recorder: GenAiMetricsRecorder) => void): void {
    const { recorder } = this;
    if (!recorder) return;
    try {
      record(recorder);
    } catch (error) {
      logWarn('[GenAiMetrics] Failed to record metric', { cause: error });
    }
  }
}
