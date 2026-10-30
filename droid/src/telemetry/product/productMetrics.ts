/**
 * CLI wiring for in-process product metric aggregation (AC-756).
 *
 * When the AggregatedProductMetrics flag is enabled, hosts a ProductOtelClient
 * and registers it as the Metrics facade's aggregated sink: every Metrics.*
 * call is aggregated locally and exported as OTLP deltas once per interval,
 * while the legacy per-event emissions get stamped with
 * `metricsAggregated: true` so ingest can drop its per-event OTel export leg
 * (Axiom is unaffected).
 */

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ClientType } from '@factory/common/shared';
import { logInfo, logWarn, Metrics } from '@factory/logging';
import { ProductOtelClient } from '@factory/logging/node';
import { getAuthedUser } from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';

import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { ExitDestination } from '@/services/exitCourier/enums';
import {
  getFactoryTelemetryConsent,
  whenFactoryTelemetryConsentKnown,
} from '@/telemetry/consent';
import { ConsentGatedMetricExporter } from '@/telemetry/ConsentGatedMetricExporter';
import { FactoryTelemetryConsent } from '@/telemetry/enums';
import { createSpoolableMetricExporter } from '@/telemetry/spoolableOtlpExporters';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';

// Same Cloud Run collector the customer OTel client targets (see
// CustomerOtelClient); the product stream is separated by
// service.namespace=factory-product, not by endpoint.
const DEFAULT_PRODUCT_OTEL_ENDPOINT =
  process.env.FACTORY_ENV === 'production'
    ? 'https://otel-collector-123358924663.us-central1.run.app'
    : 'https://otel-collector-dev-i2uucsj4hq-uc.a.run.app';

let client: ProductOtelClient | null = null;
let starting = false;
let shutDown = false;

export function resolveProductEndpoint(): string {
  return (
    process.env.OTEL_PRODUCT_ENDPOINT ||
    process.env.OTEL_CUSTOMER_ENDPOINT ||
    DEFAULT_PRODUCT_OTEL_ENDPOINT
  );
}

function resolveExportInterval(): number | undefined {
  const raw =
    process.env.OTEL_PRODUCT_METRIC_EXPORT_INTERVAL ||
    process.env.OTEL_METRIC_EXPORT_INTERVAL;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function isProductMetricsAggregationEnabled(): boolean {
  return getFlag(FactoryFeatureFlags.AggregatedProductMetrics);
}

/**
 * Idempotent; called once with the disk-cached flag value and again after the
 * remote flag fetch settles, mirroring startCustomerOtelEventSubscriber.
 */
export async function startProductMetricsAggregation(): Promise<void> {
  if (client || starting) return;

  try {
    if (getRuntimeAuthConfig().airgapEnabled) return;
  } catch {
    // Runtime auth config may not be initialized in some test contexts.
    return;
  }

  if (!isProductMetricsAggregationEnabled()) return;

  const consent = getFactoryTelemetryConsent();
  if (consent === FactoryTelemetryConsent.Unknown) {
    whenFactoryTelemetryConsentKnown(() => {
      if (!shutDown) void startProductMetricsAggregation();
    });
    return;
  }
  if (consent === FactoryTelemetryConsent.Denied) return;

  starting = true;
  try {
    // Names and values mirror the per-event tags in CliTelemetryClient so the
    // aggregated and per-event cohorts populate the same BigQuery columns:
    // the parser resolves client_platform and environment from these keys and
    // otherwise writes NULL.
    const resourceAttributes: Record<string, string> = {
      clientPlatform: 'cli',
      environment: getEnv().deploymentEnv,
    };
    try {
      const auth = await getAuthedUser(getRuntimeAuthConfig());
      if (auth?.userId) resourceAttributes['user.id'] = auth.userId;
      if (auth?.orgId) resourceAttributes['organization.id'] = auth.orgId;
    } catch {
      // Identity is best-effort; export proceeds without it.
    }

    client = new ProductOtelClient({
      serviceName: ClientType.CLI,
      serviceVersion: process.env.CLI_VERSION || 'unknown',
      endpoint: resolveProductEndpoint(),
      exportIntervalMillis: resolveExportInterval(),
      resourceAttributes,
      getContextAttributes: () =>
        CliTelemetryClient.getInstance().getProductMetricContextAttributes(),
      createExporter: (config) =>
        createSpoolableMetricExporter(config, ExitDestination.ProductMetrics),
      wrapExporter: (exporter) => new ConsentGatedMetricExporter(exporter),
      onWarning: (message) => logWarn(message),
    });
    Metrics.setAggregatedSink(client);
    logInfo('[ProductMetrics] In-process metric aggregation enabled');
  } catch (error) {
    logWarn('[ProductMetrics] Failed to start metric aggregation', {
      cause: error,
    });
  } finally {
    starting = false;
  }
}

export async function flushProductMetrics(): Promise<void> {
  await client?.forceFlush();
}

export async function shutdownProductMetrics(): Promise<void> {
  shutDown = true;
  const current = client;
  if (!current) return;
  client = null;
  Metrics.setAggregatedSink(null);
  await current.shutdown();
}
