/**
 * Custom OTLP exporter that adds common attributes (user.id, user.email,
 * organization.id, session.id, model.id, parent_session.id) to all metrics at
 * export time.
 * This is more efficient as auth is fetched once per export batch.
 *
 * Everything stamped here reaches both legs, so nothing customer-bound
 * belongs in it: `OTEL_RESOURCE_ATTRIBUTES` is spread onto the customer leg's
 * datapoints by `CustomerResourceMetricExporter`, below the fan-out.
 */

import { ExportResultCode } from '@opentelemetry/core';
import {
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

import { logException } from '@factory/logging';
import { getAuthedUser } from '@factory/runtime/auth';
import { toError } from '@factory/utils/errors';
import { withTimeout } from '@factory/utils/function';

import { getRuntimeAuthConfig } from '@/environment';
import { getSettingsService } from '@/services/SettingsService';
import { getCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import {
  DelegatingMetricExporter,
  withRewrittenDatapointAttributes,
} from '@/telemetry/customer/DelegatingMetricExporter';
import {
  isAggregateGranularity,
  stripAggregateModeAttributes,
} from '@/telemetry/customer/granularity';

import type { TelemetrySettings } from '@factory/common/settings';
import type { Attributes } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';

/**
 * Ceiling on the per-batch auth lookup. The API-key path performs a whoami
 * request with no abort signal, and a connection that stalls rather than
 * fails would otherwise leave `export()` awaiting forever — the one way past
 * its exactly-one-callback contract, since a callback that never fires stalls
 * the metric reader until its own timeout.
 */
const AUTH_LOOKUP_TIMEOUT_MS = 5_000;

export class AttributeEnhancingExporter extends DelegatingMetricExporter {
  private readonly managedTelemetry: TelemetrySettings | undefined;

  /**
   * @param baseExporter Wrapped exporter. Sits above the fan-out rather than on
   * each leg, so the per-batch lookups and the ResourceMetrics rebuild happen
   * once for every sink.
   * @param options.managedTelemetry Org-managed telemetry block, read from the
   * Org settings level only. Supplies the granularity mode; omit it to resolve
   * granularity from the environment alone.
   */
  constructor(
    baseExporter: PushMetricExporter,
    options?: { managedTelemetry?: TelemetrySettings }
  ) {
    super(baseExporter);
    this.managedTelemetry = options?.managedTelemetry;
  }

  async export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): Promise<void> {
    let enhancedMetrics: ResourceMetrics;
    // Nothing may escape this block: `export()` must reach exactly one
    // resultCallback invocation, or the metric reader's export promise never
    // settles and the reader stalls until its timeout.
    try {
      // Resolved once per batch (fail-closed inside the primitive) so the
      // enrichment and fallback paths cannot disagree on the strip decision.
      const isAggregateMode = isAggregateGranularity(this.managedTelemetry);

      try {
        // Fetch common attributes once for this export batch. Deadlined so a
        // hung lookup degrades to the enrichment-failure path below instead
        // of leaving the batch unsettled.
        const auth = await withTimeout(
          getAuthedUser(getRuntimeAuthConfig()),
          AUTH_LOOKUP_TIMEOUT_MS
        );
        const sessionId = getCustomerTelemetrySessionId();

        let modelId: string | undefined;
        try {
          modelId = getSettingsService().getModel();
        } catch {
          // SettingsService may not be initialized yet
        }

        // Aggregate mode omits the identity stamps rather than substituting
        // placeholders: a constant value is still a datapoint dimension.
        const commonAttributes: Record<string, string> = {
          ...(isAggregateMode
            ? {}
            : {
                'user.id': auth?.userId ?? 'anonymous',
                'user.email': auth?.email || 'unknown',
              }),
          'organization.id': auth?.orgId ?? 'unknown',
          'session.id': sessionId ?? 'unknown',
        };

        if (modelId) {
          commonAttributes['model.id'] = modelId;
        }

        // parent_session_id from env var (for CI/headless linking)
        const parentSessionId = process.env.DROID_PARENT_SESSION_ID;
        if (parentSessionId) {
          commonAttributes['parent_session.id'] = parentSessionId;
        }

        // Create enhanced metrics with common attributes added to all data points
        enhancedMetrics =
          AttributeEnhancingExporter.enhanceMetricsWithAttributes(
            metrics,
            commonAttributes,
            isAggregateMode
          );
      } catch (error) {
        logException(
          error,
          '[AttributeEnhancingExporter] Failed to add common attributes'
        );
        // Enrichment is best-effort, but the aggregate-mode identity strip is
        // a guarantee, so it must not fail open: strip the original batch
        // before the fallback export. A failing strip propagates to the drop
        // below rather than exporting identity the org asked to suppress.
        enhancedMetrics = isAggregateMode
          ? AttributeEnhancingExporter.enhanceMetricsWithAttributes(
              metrics,
              {},
              true
            )
          : metrics;
      }
    } catch (error) {
      // The callback has not fired on any path that lands here. It fires
      // before the log call so a throwing logger cannot leave the batch
      // unsettled.
      resultCallback({ code: ExportResultCode.FAILED, error: toError(error) });
      logException(
        error,
        '[AttributeEnhancingExporter] Dropping metrics batch'
      );
      return;
    }

    // Exactly one of this call or the drop above may invoke resultCallback.
    return this.delegate.export(enhancedMetrics, resultCallback);
  }

  /**
   * Add common attributes to all data points in the metrics
   */
  private static enhanceMetricsWithAttributes(
    metrics: ResourceMetrics,
    commonAttributes: Record<string, string>,
    isAggregateMode: boolean
  ): ResourceMetrics {
    return withRewrittenDatapointAttributes(metrics, (dataPointAttributes) => {
      // The identity stamps win over whatever the datapoint carried, except
      // the two that are keys rather than identity: `model.id` and
      // `session.id` stamps read the process's current model and session at
      // export time, so a datapoint that names the model that served it or
      // the session that emitted it is more precise and keeps its own value.
      const attributes: Attributes = {
        ...dataPointAttributes,
        ...commonAttributes,
        ...(dataPointAttributes['model.id'] !== undefined && {
          'model.id': dataPointAttributes['model.id'],
        }),
        ...(dataPointAttributes['session.id'] !== undefined && {
          'session.id': dataPointAttributes['session.id'],
        }),
      };
      if (isAggregateMode) stripAggregateModeAttributes(attributes);
      return attributes;
    });
  }
}
