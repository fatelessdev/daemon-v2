import { ExportResultCode } from '@opentelemetry/core';
import { DataPointType } from '@opentelemetry/sdk-metrics';

import { FACTORY_SKILL_NAMES } from '@factory/common/telemetry';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { DelegatingMetricExporter } from '@factory/logging/node';

import { CUSTOMER_METER_NAME } from '@/telemetry/customer/constants';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { FactoryMetricRequestSchema } from '@/telemetry/customer/schemas';
import { SkillActivationSource } from '@/telemetry/enums';

import type { ExportResult } from '@opentelemetry/core';
import type {
  DataPoint,
  MetricData,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

const safeSkillLocations: ReadonlySet<string> = new Set(
  Object.values(SkillLocation)
);

/** Shared policy for live SDK points and pre-upgrade serialized exit spools. */
function isAllowedPoint(
  metricName: string,
  values: (key: string) => readonly unknown[]
): boolean {
  if (
    metricName !== MetricName.SKILL_INVOCATIONS &&
    metricName !== MetricName.SKILL_INSTALLED &&
    (metricName !== MetricName.SLASH_COMMAND_INVOCATIONS ||
      values(AttributeName.SKILL_ACTIVATION_SOURCE).length === 0)
  ) {
    return true;
  }
  const nameKey =
    metricName === MetricName.SLASH_COMMAND_INVOCATIONS
      ? AttributeName.SLASH_COMMAND_NAME
      : AttributeName.SKILL_NAME;
  const names = values(nameKey);
  return (
    names.length === 1 &&
    typeof names[0] === 'string' &&
    FACTORY_SKILL_NAMES.has(names[0]) &&
    // Dropping the point rather than deleting plugin IDs avoids collapsing
    // independently aggregated series into duplicate label sets.
    values(AttributeName.SKILL_PLUGIN_ID).length === 0 &&
    values(AttributeName.SKILL_LOCATION).every(
      (location) =>
        typeof location === 'string' && safeSkillLocations.has(location)
    ) &&
    [AttributeName.SKILL_NAME, AttributeName.SLASH_COMMAND_NAME].every((key) =>
      values(key).every(
        (name) => typeof name === 'string' && FACTORY_SKILL_NAMES.has(name)
      )
    ) &&
    values(AttributeName.SKILL_ACTIVATION_SOURCE).every(
      (source) =>
        source === SkillActivationSource.SlashCommand ||
        source === SkillActivationSource.Tool
    )
  );
}

/**
 * Factory-only point suppression before serialization and exit-spool storage.
 * Never mutate the shared batch: the organization's leg keeps full attributes.
 */
export class FactorySkillMetricExporter extends DelegatingMetricExporter {
  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ): void {
    const filterPoints = <
      M extends { dataPoints: readonly DataPoint<unknown>[] },
    >(
      metric: M,
      name: string
    ): M => ({
      ...metric,
      dataPoints: metric.dataPoints.filter((point) =>
        isAllowedPoint(name, (key) =>
          key in point.attributes ? [point.attributes[key]] : []
        )
      ),
    });
    const filterMetric = (metric: MetricData): MetricData => {
      switch (metric.dataPointType) {
        case DataPointType.SUM:
        case DataPointType.GAUGE:
        case DataPointType.HISTOGRAM:
        case DataPointType.EXPONENTIAL_HISTOGRAM:
          return filterPoints(metric, metric.descriptor.name);
        default: {
          const exhaustive: never = metric;
          return exhaustive;
        }
      }
    };
    const scopeMetrics = metrics.scopeMetrics.flatMap((scope) => {
      if (
        scope.scope.name !== CUSTOMER_METER_NAME ||
        scope.metrics.length === 0
      ) {
        return [scope];
      }
      const filtered = scope.metrics
        .map(filterMetric)
        .filter((metric) => metric.dataPoints.length > 0);
      return filtered.length > 0 ? [{ ...scope, metrics: filtered }] : [];
    });
    if (scopeMetrics.length === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    this.delegate.export({ ...metrics, scopeMetrics }, resultCallback);
  }
}

/**
 * The courier bypasses SDK exporters when replaying old spools. Enforce the
 * same policy at that last FactoryMetrics egress boundary. Undefined means
 * empty or malformed: never fall back to posting the unfiltered body.
 */
export function filterFactorySkillMetricBody(
  body: Uint8Array
): Uint8Array | undefined {
  try {
    const parsed = FactoryMetricRequestSchema.safeParse(
      JSON.parse(Buffer.from(body).toString('utf8'))
    );
    if (!parsed.success) return undefined;
    const resourceMetrics = parsed.data.resourceMetrics.flatMap((resource) => {
      const scopeMetrics = (resource.scopeMetrics ?? []).flatMap((scope) => {
        if (scope.scope?.name !== CUSTOMER_METER_NAME) return [scope];
        const metrics = (scope.metrics ?? []).flatMap((metric) => {
          if (
            metric.name !== MetricName.SKILL_INVOCATIONS &&
            metric.name !== MetricName.SKILL_INSTALLED &&
            metric.name !== MetricName.SLASH_COMMAND_INVOCATIONS
          )
            return [metric];
          const filtered = { ...metric };
          let surviving = 0;
          for (const kind of [
            'sum',
            'gauge',
            'histogram',
            'exponentialHistogram',
          ] as const) {
            const data = metric[kind];
            if (!data) continue;
            const dataPoints = (data.dataPoints ?? []).filter((point) =>
              isAllowedPoint(metric.name, (key) =>
                (point.attributes ?? [])
                  .filter((attribute) => attribute.key === key)
                  .map((attribute) => {
                    const value = attribute.value;
                    if (typeof value !== 'object' || value === null)
                      return undefined;
                    // A tolerant read must not grant write admission to an
                    // ambiguous or unknown protected AnyValue representation.
                    const keys = Object.keys(value);
                    if (keys.length !== 1 || keys[0] !== 'stringValue')
                      return undefined;
                    return 'stringValue' in value &&
                      typeof value.stringValue === 'string'
                      ? value.stringValue
                      : undefined;
                  })
              )
            );
            surviving += dataPoints.length;
            filtered[kind] = { ...data, dataPoints };
          }
          if (surviving > 0) return [filtered];
          return [];
        });
        return metrics.length > 0 ? [{ ...scope, metrics }] : [];
      });
      return scopeMetrics.length > 0 ? [{ ...resource, scopeMetrics }] : [];
    });
    if (resourceMetrics.length === 0) return undefined;
    // Always re-emit parsed data: duplicate JSON object keys can leave raw
    // private bytes behind even when every parsed point is safe.
    return Buffer.from(JSON.stringify({ ...parsed.data, resourceMetrics }));
  } catch {
    return undefined;
  }
}
