import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import {
  OTLPMetricExporterBase,
  type OTLPMetricExporterOptions,
} from '@opentelemetry/exporter-metrics-otlp-http';
import {
  OTLPExporterBase,
  type IOtlpExportDelegate,
  type OTLPExporterNodeConfigBase,
} from '@opentelemetry/otlp-exporter-base';
import {
  convertLegacyHttpOptions,
  createOtlpHttpExportDelegate,
} from '@opentelemetry/otlp-exporter-base/node-http';
import {
  JsonMetricsSerializer,
  JsonTraceSerializer,
  MetricsExporterMetricsHelper,
  TraceExporterMetricsHelper,
  type IExporterMetricsHelper,
  type ISerializer,
} from '@opentelemetry/otlp-transformer';

import { MetaError } from '@factory/logging/errors';
import { toError } from '@factory/utils/errors';

import {
  ExitEnvelopeKind,
  type ExitDestination,
} from '@/services/exitCourier/enums';
import { getExitSpool, type ExitSpool } from '@/services/exitCourier/ExitSpool';

import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';
import type { SpanExporter } from '@opentelemetry/sdk-trace-node';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

type OtlpSignal<Internal> = {
  identifier: string;
  resourcePath: string;
  /** `otel.component.type`, the incubating semconv value the SDK's own exporter reports. */
  componentType: string;
  metricsHelper: IExporterMetricsHelper<Internal>;
};

/**
 * The OTLP/HTTP JSON export the SDK's own exporters perform, except that
 * while an exit spool is open each batch is serialized into the spool
 * instead of sent, so an exiting process never waits on the collector. The
 * spooled batch names only its `destination`: the courier resolves the URL
 * and headers itself, as the configured ones can carry credentials.
 */
function createSpoolableDelegate<Internal>(
  config: OTLPExporterNodeConfigBase,
  signal: OtlpSignal<Internal>,
  serializer: ISerializer<Internal, unknown>,
  destination: ExitDestination
): IOtlpExportDelegate<Internal> {
  const http = convertLegacyHttpOptions(
    config,
    signal.identifier,
    signal.resourcePath,
    JSON_HEADERS
  );
  const network = createOtlpHttpExportDelegate(
    http,
    serializer,
    signal.componentType,
    signal.metricsHelper,
    undefined
  );
  const spoolBatch = (spool: ExitSpool, items: Internal) => {
    const body = serializer.serializeRequest(items);
    if (!body) throw new MetaError('OTLP batch did not serialize');
    spool.append({
      kind: ExitEnvelopeKind.Http,
      destination,
      bodyBase64: Buffer.from(body).toString('base64'),
    });
  };
  return {
    export(items, resultCallback: (result: ExportResult) => void) {
      const spool = getExitSpool();
      if (!spool) {
        network.export(items, resultCallback);
        return;
      }
      try {
        spoolBatch(spool, items);
      } catch (error) {
        resultCallback({
          code: ExportResultCode.FAILED,
          error: toError(error),
        });
        return;
      }
      resultCallback({ code: ExportResultCode.SUCCESS });
    },
    // Waiting out an export already on the wire would put the network back
    // on the exit path; once the spool is open, that one batch is the cost.
    forceFlush: () =>
      getExitSpool() ? Promise.resolve() : network.forceFlush(),
    shutdown: () => (getExitSpool() ? Promise.resolve() : network.shutdown()),
    setMetrics: (metrics) => network.setMetrics(metrics),
  };
}

export function createSpoolableTraceExporter(
  config: OTLPExporterNodeConfigBase,
  destination: ExitDestination
): SpanExporter {
  return new OTLPExporterBase(
    createSpoolableDelegate(
      config,
      {
        identifier: 'TRACES',
        resourcePath: 'v1/traces',
        componentType: 'otlp_http_span_exporter',
        metricsHelper: TraceExporterMetricsHelper,
      },
      JsonTraceSerializer,
      destination
    )
  );
}

export function createSpoolableMetricExporter(
  config: OTLPMetricExporterOptions,
  destination: ExitDestination
): PushMetricExporter {
  return new OTLPMetricExporterBase(
    createSpoolableDelegate(
      config,
      {
        identifier: 'METRICS',
        resourcePath: 'v1/metrics',
        componentType: 'otlp_http_metric_exporter',
        metricsHelper: MetricsExporterMetricsHelper,
      },
      JsonMetricsSerializer,
      destination
    ),
    config
  );
}
