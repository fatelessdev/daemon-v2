/**
 * In-process aggregation client for factory-product metrics (AC-756).
 *
 * Receives every Metrics facade emission via the AggregatedMetricsSink hook
 * and aggregates it with the OTel metrics SDK, so the collector sees one
 * datapoint per (metric, attribute set) per export interval instead of one
 * per call. Node-only (CLI, desktop main process); modeled on the CLI's
 * CustomerOtelClient. Hosting surfaces provide endpoint, identity, and
 * service naming via options.
 */

import os from 'node:os';

import {
  AggregationTemporalityPreference,
  OTLPMetricExporter,
  type OTLPMetricExporterOptions,
} from '@opentelemetry/exporter-metrics-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AggregationType,
  InstrumentType,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

import { AggregatedMetricKind } from '../metrics/enums';
import { AggregatedMetricsSink, MetricLabels } from '../metrics/types';
import {
  ConsentGatedMetricExporter,
  withConsentCheckedHeaders,
} from './ConsentGatedMetricExporter';
import {
  PRODUCT_METRIC_ALLOWED_ATTRIBUTES,
  PRODUCT_METRIC_PER_EVENT_ONLY_ATTRIBUTES,
} from './constants';
import { ProductOtelClientOptions } from './types';

import type {
  Attributes,
  Counter,
  Gauge,
  Histogram,
  Meter,
} from '@opentelemetry/api';

const METER_NAME = 'factory-product-metrics';

const DEFAULT_EXPORT_INTERVAL_MS = 60000; // 60 seconds
const DEFAULT_EXPORTER_TIMEOUT_MS = 10000; // 10 seconds

/**
 * Metric names matching this pattern are recorded as histograms even when
 * emitted through Metrics.addToCounter: many existing latency metrics were
 * wired through the counter API because the legacy per-event path did not
 * distinguish instrument kinds.
 */
const LATENCY_NAME_PATTERN = /(_latency(_ms|_p\d+)?|_duration(_ms)?)$/;

function getMetricsUrl(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, '')}/v1/metrics`;
}

/**
 * ProductOtelClient - aggregates product metrics in-process and exports OTLP
 * deltas on a fixed interval. Never throws from the record path.
 */
export class ProductOtelClient implements AggregatedMetricsSink {
  private meterProvider: MeterProvider;

  private meter: Meter;

  private counters = new Map<string, Counter>();

  private gauges = new Map<string, Gauge>();

  private histograms = new Map<string, Histogram>();

  private warnedAttributeKeys = new Set<string>();

  private onWarning?: (message: string) => void;

  private getContextAttributes?: ProductOtelClientOptions['getContextAttributes'];

  constructor(options: ProductOtelClientOptions) {
    this.onWarning = options.onWarning;
    this.getContextAttributes = options.getContextAttributes;

    const exporterConfig: OTLPMetricExporterOptions = {
      url: getMetricsUrl(options.endpoint),
      headers: withConsentCheckedHeaders(
        async () => options.headers ?? {},
        options.getConsent
      ),
      timeoutMillis: DEFAULT_EXPORTER_TIMEOUT_MS,
      // Delta temporality: each export carries only the interval's new
      // values, matching the per-event stream's additive semantics.
      temporalityPreference: AggregationTemporalityPreference.DELTA,
    };
    // Also drops the final batch the reader exports while shutting down,
    // which a consent withdrawal triggers.
    const exporter = new ConsentGatedMetricExporter(
      options.createExporter?.(exporterConfig) ??
        new OTLPMetricExporter(exporterConfig),
      options.getConsent
    );

    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
      [ATTR_SERVICE_VERSION]: options.serviceVersion,
      'service.namespace': 'factory-product',
      'os.type': process.platform,
      'os.version': os.release(),
      'host.arch': process.arch,
      ...options.resourceAttributes,
    });

    // Not registered as the global provider: product metrics stay isolated
    // from customer/system telemetry.
    this.meterProvider = new MeterProvider({
      resource,
      // Every histogram instrument aggregates as a base-2 exponential
      // histogram (AC-906): bucket boundaries derive from the observed data
      // instead of a shared millisecond-latency ladder, which was degenerate
      // for non-latency metrics (ratios landed 100% in bucket 0; token counts
      // overflowed the top bound and pinned p99 at 30,000). The default
      // maxSize of 160 buckets auto-downscales rather than truncating. Do not
      // disable recordMinMax: the warehouse clamps percentile estimates into
      // the observed range, which makes single-observation datapoints exact.
      views: [
        {
          instrumentType: InstrumentType.HISTOGRAM,
          aggregation: { type: AggregationType.EXPONENTIAL_HISTOGRAM },
        },
      ],
      readers: [
        new PeriodicExportingMetricReader({
          exporter,
          exportIntervalMillis:
            options.exportIntervalMillis ?? DEFAULT_EXPORT_INTERVAL_MS,
        }),
      ],
    });
    this.meter = this.meterProvider.getMeter(
      METER_NAME,
      options.serviceVersion
    );
  }

  public record(
    kind: AggregatedMetricKind,
    metric: string,
    value: number,
    labels: MetricLabels
  ): void {
    try {
      if (!Number.isFinite(value)) return;

      const attributes = this.toAttributes(labels);

      if (
        kind === AggregatedMetricKind.Histogram ||
        LATENCY_NAME_PATTERN.test(metric)
      ) {
        this.getHistogram(metric).record(value, attributes);
        return;
      }

      if (kind === AggregatedMetricKind.Gauge) {
        this.getGauge(metric).record(value, attributes);
        return;
      }

      // Counters are monotonic; drop negative increments instead of skewing.
      if (value < 0) return;
      this.getCounter(metric).add(value, attributes);
    } catch {
      // Never propagate errors (or logging) back into the Metrics facade.
    }
  }

  private toAttributes(labels: MetricLabels): Attributes {
    const attributes: Attributes = {};
    // Labels are applied after context so an explicit label wins.
    this.addAttributes(attributes, this.readContextAttributes());
    this.addAttributes(attributes, labels);
    return attributes;
  }

  private readContextAttributes(): object {
    if (!this.getContextAttributes) return {};
    try {
      return this.getContextAttributes();
    } catch {
      return {};
    }
  }

  private addAttributes(attributes: Attributes, source: object): void {
    for (const [key, raw] of Object.entries(source)) {
      if (raw === undefined || raw === null) continue;
      if (!PRODUCT_METRIC_ALLOWED_ATTRIBUTES.has(key)) {
        this.warnStrippedKey(key);
        continue;
      }
      // Scalar types are preserved rather than stringified so the OTLP value
      // type matches the per-event exporter (`toOtlpAnyValue` in
      // apps/functions/src/otlpMetricsExport.ts). The parser writes the
      // decoded value straight into the BigQuery `attributes` JSON column, so
      // stringifying here would land `"true"` where the per-event cohort has
      // `true`, and typed accessors like `BOOL(attributes.isError)` would
      // return NULL for one cohort only.
      if (typeof raw === 'string' || typeof raw === 'boolean') {
        attributes[key] = raw;
      } else if (typeof raw === 'number') {
        // Non-finite numbers serialize to JSON null; the per-event exporter
        // drops them, so drop them here too instead of emitting a null.
        if (Number.isFinite(raw)) attributes[key] = raw;
      }
    }
  }

  private warnStrippedKey(key: string): void {
    // Documented per-event-only labels are stripped by design; warning on
    // them would just add noise on every process's first emission.
    if (PRODUCT_METRIC_PER_EVENT_ONLY_ATTRIBUTES.has(key)) return;
    if (!this.onWarning || this.warnedAttributeKeys.has(key)) return;
    this.warnedAttributeKeys.add(key);
    this.onWarning(
      `[ProductOtelClient] Stripped non-allowlisted metric label '${key}'. ` +
        'Add it to PRODUCT_METRIC_ALLOWED_ATTRIBUTES if it is low-cardinality.'
    );
  }

  private getCounter(metric: string): Counter {
    let counter = this.counters.get(metric);
    if (!counter) {
      counter = this.meter.createCounter(metric, {
        description: `Product counter metric: ${metric}`,
      });
      this.counters.set(metric, counter);
    }
    return counter;
  }

  private getGauge(metric: string): Gauge {
    let gauge = this.gauges.get(metric);
    if (!gauge) {
      gauge = this.meter.createGauge(metric, {
        description: `Product gauge metric: ${metric}`,
      });
      this.gauges.set(metric, gauge);
    }
    return gauge;
  }

  private getHistogram(metric: string): Histogram {
    let histogram = this.histograms.get(metric);
    if (!histogram) {
      histogram = this.meter.createHistogram(metric, {
        description: `Product histogram metric: ${metric}`,
      });
      this.histograms.set(metric, histogram);
    }
    return histogram;
  }

  public async forceFlush(): Promise<void> {
    await this.meterProvider.forceFlush();
  }

  public async shutdown(): Promise<void> {
    await this.meterProvider.shutdown();
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
  }
}
