/**
 * Customer metrics interface
 * Provides a clean API for recording customer-facing metrics
 */

import { RoutingReason } from '@factory/common/api/analytics';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';

import {
  CUSTOMER_METER_NAME,
  METRIC_UNITS,
} from '@/telemetry/customer/constants';
import { CustomerOtelClient } from '@/telemetry/customer/CustomerOtelClient';
import { getCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';

import type { Attributes, Counter, Gauge, Histogram } from '@opentelemetry/api';

/**
 * CustomerMetrics - Static class for customer telemetry metrics
 *
 * @example
 * // Record a counter
 * CustomerMetrics.addToCounter(MetricName.TOOL_EXECUTION_COUNT, 1, {
 *   'tool.name': 'execute',
 * });
 *
 * // Record a histogram (for duration/latency)
 * CustomerMetrics.recordHistogram(MetricName.TOOL_EXECUTION_DURATION, durationMs, {
 *   'tool.name': 'execute',
 * });
 *
 * // Set a gauge (for current values)
 * CustomerMetrics.setGauge(MetricName.SESSION_MESSAGE_COUNT, messageCount, {
 *   'session.id': sessionId,
 * });
 */
export class CustomerMetrics {
  private static client: CustomerOtelClient | null = null;

  // Cache instruments to avoid recreating them
  private static counters = new Map<string, Counter>();

  private static gauges = new Map<string, Gauge>();

  private static histograms = new Map<string, Histogram>();

  /**
   * Retain the telemetry client, or keep the one already retained.
   *
   * Returns the effective client rather than void: a second init must not
   * leave two subsystems pointing at different clients, and only this method
   * knows which one won.
   *
   * `makeClient` is a factory rather than a client so a caller with a
   * configured client to offer does not build one, with its own exporter
   * providers, only to have it discarded.
   */
  public static initialize(
    makeClient?: () => CustomerOtelClient
  ): CustomerOtelClient {
    this.client ??= makeClient?.() ?? new CustomerOtelClient();
    return this.client;
  }

  public static enable() {
    if (!this.client) {
      this.initialize();
    }
    this.client?.enable();
  }

  /**
   * Increment a counter metric
   * Use for: counts, totals (e.g., request count, error count)
   * Automatically includes user.id and organization.id attributes
   *
   * @param metric - Metric name from MetricName enum
   * @param value - Value to add to the counter (typically 1)
   * @param attributes - Optional attributes/labels for the metric
   */
  public static addToCounter(
    metric: MetricName,
    value: number,
    attributes: Attributes = {}
  ): void {
    if (!this.client) return;

    // Instrument creation sits inside the guard too: telemetry must never
    // break the operation it is counting.
    try {
      const meter = this.client.getMeter(CUSTOMER_METER_NAME);
      if (!meter) return;

      let counter = CustomerMetrics.counters.get(metric);
      if (!counter) {
        counter = meter.createCounter(metric, {
          description: `Counter metric: ${metric}`,
          unit: METRIC_UNITS[metric],
        });
        CustomerMetrics.counters.set(metric, counter);
      }

      counter.add(value, attributes);
    } catch (error) {
      logWarn('[CustomerMetrics] Failed to record counter', {
        cause: error,
        name: metric,
      });
    }
  }

  /**
   * Count one router-served assistant message under the reason Auto served
   * it on that model. Admin analytics joins the counts to the persisted
   * messages on (session, model), which remain the source of truth for what
   * was served and when; no message identifier leaves the machine.
   *
   * `servedModelId` is the model that answered, which under a refusal
   * handoff is the fallback rather than the routed pick. It is set here
   * because the exporter's own `model.id` stamp reads the session's current
   * model at export time, which is the wrong model for exactly those
   * messages. `servedByFallbackModel` marks that handoff: for that message
   * alone the reason is `model_unavailable` whatever the pick's reason says.
   *
   * `pickReason` undefined means the host has no cached pick to explain
   * (a resumed session whose pick predates the reason field); nothing is
   * emitted and analytics reports the message as unattributed rather than
   * inventing a reason.
   *
   * `session.id` is part of the datapoint key, not left to the exporter's
   * stamp: the SDK aggregates increments with identical attributes before
   * export, so two sessions in one process (a parent and its subagents, or a
   * daemon serving several) would otherwise share one series that the stamp
   * assigns wholesale to whichever session is active at export time. Without
   * a session there is nothing to join the count to, so nothing is emitted.
   *
   * The flag is read per call: it arrives from the remote fetch after
   * telemetry starts, and the org's telemetry opt-in is enforced by the
   * client guard in `addToCounter`.
   */
  public static recordRouterReason(args: {
    servedModelId: string;
    pickReason: RoutingReason | undefined;
    servedByFallbackModel: boolean;
  }): void {
    if (!getFlag(FactoryFeatureFlags.RouterTransparencyAnalytics)) return;
    const reason = args.servedByFallbackModel
      ? RoutingReason.ModelUnavailable
      : args.pickReason;
    if (reason === undefined) return;
    const sessionId = getCustomerTelemetrySessionId();
    if (sessionId === null) return;
    this.addToCounter(MetricName.ROUTER_REASON, 1, {
      [AttributeName.ROUTER_REASON]: reason,
      [AttributeName.MODEL_ID]: args.servedModelId,
      [AttributeName.SESSION_ID]: sessionId,
    });
  }

  /**
   * Set a gauge metric (current value)
   * Use for: current state values (e.g., active sessions, queue size)
   * Implemented using UpDownCounter which allows adding positive/negative values
   * Automatically includes user.id and organization.id attributes
   *
   * @param metric - Metric name from MetricName enum
   * @param value - Current value
   * @param attributes - Optional attributes/labels for the metric
   */
  public static setGauge(
    metric: MetricName,
    value: number,
    attributes: Attributes = {}
  ): void {
    if (!this.client) return;

    try {
      const meter = this.client.getMeter(CUSTOMER_METER_NAME);
      if (!meter) return;

      let gauge = CustomerMetrics.gauges.get(metric);
      if (!gauge) {
        gauge = meter.createGauge(metric, {
          description: `Gauge metric: ${metric}`,
          unit: METRIC_UNITS[metric],
        });
        CustomerMetrics.gauges.set(metric, gauge);
      }

      gauge.record(value, attributes);
    } catch (error) {
      logWarn('[CustomerMetrics] Failed to record gauge', {
        cause: error,
        name: metric,
      });
    }
  }

  /**
   * Record a histogram metric (distribution of values)
   * Use for: durations, sizes, latencies
   * Automatically includes user.id and organization.id attributes
   *
   * @param metric - Metric name from MetricName enum
   * @param value - Value to record
   * @param attributes - Optional attributes/labels for the metric
   */
  public static recordHistogram(
    metric: MetricName,
    value: number,
    attributes: Attributes = {}
  ): void {
    if (!this.client) return;

    try {
      const meter = this.client.getMeter(CUSTOMER_METER_NAME);
      if (!meter) return;

      let histogram = CustomerMetrics.histograms.get(metric);
      if (!histogram) {
        histogram = meter.createHistogram(metric, {
          description: `Histogram metric: ${metric}`,
          unit: METRIC_UNITS[metric],
        });
        CustomerMetrics.histograms.set(metric, histogram);
      }

      histogram.record(value, attributes);
    } catch (error) {
      logWarn('[CustomerMetrics] Failed to record histogram', {
        cause: error,
        name: metric,
      });
    }
  }

  /**
   * Shutdown OTEL client gracefully
   * Call before process exit to ensure metrics are flushed
   */
  static async shutdown(): Promise<void> {
    if (this.client) {
      await this.client.shutdown();
      this.client = null;
      this.counters.clear();
      this.gauges.clear();
      this.histograms.clear();
    }
  }

  /**
   * Force flush pending metrics immediately
   * Useful for testing
   */
  static async forceFlush(): Promise<void> {
    if (this.client) {
      await this.client.forceFlush();
    }
  }
}
