/**
 * Resource attributes for the customer-bound exporters.
 *
 * The variable is the operator's way of tagging their own telemetry (tenant,
 * cost centre, fleet), so it belongs on the organization's collector and
 * nowhere else. `CustomerResourceSpanExporter` and
 * `CustomerResourceMetricExporter` attach the resource built here by rewriting
 * it on a copy of the payload: the Factory-bound metric exporter is handed the
 * very same `ResourceMetrics` object, so a mutation would reach it too.
 */

import {
  detectResources,
  envDetector,
  resourceFromAttributes,
} from '@opentelemetry/resources';

import { SpanAttribute } from '@factory/logging/tracing';

import {
  isAggregateGranularity,
  stripAggregateModeAttributes,
} from '@/telemetry/customer/granularity';

import type { TelemetrySettings } from '@factory/common/settings';
import type { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import type { Attributes } from '@opentelemetry/api';
import type { Resource } from '@opentelemetry/resources';

/**
 * Add execution machine type and merge `OTEL_RESOURCE_ATTRIBUTES` under the
 * CLI's own resource. Machine type belongs to the execution host, not the UI
 * connected to it, and is present even when the operator set no attributes.
 *
 * Reading through the SDK's `envDetector` rather than a local parser keeps the
 * grammar the spec defines (percent-decoding, length limits, discard the whole
 * value on error) instead of a second dialect of it.
 */
export function buildCustomerResource(
  droidResource: Resource,
  managedTelemetry: TelemetrySettings | undefined,
  machineType: MachineType
): Resource {
  const detected = process.env.OTEL_RESOURCE_ATTRIBUTES
    ? detectResources({ detectors: [envDetector] })
    : undefined;
  const attributes: Attributes = {
    ...detected?.attributes,
    [SpanAttribute.FACTORY_MACHINE_TYPE]: machineType,
  };

  if (isAggregateGranularity(managedTelemetry)) {
    stripAggregateModeAttributes(attributes);
  }

  // `a.merge(b)` gives b precedence, so the CLI's own identity — service.name
  // above all — survives a collision with an operator-supplied key.
  return resourceFromAttributes(attributes).merge(droidResource);
}

/**
 * `OTEL_RESOURCE_ATTRIBUTES` as flat `key=value` pairs, for the customer
 * leg's metric datapoints.
 *
 * The variable belongs on the resource, and this second, per-datapoint copy
 * of it is frozen legacy behavior that the metric consumers still query by;
 * retiring it takes this parser with it. It stays a hand parser rather than
 * the SDK's `envDetector` for the same reason: the datapoint values must not
 * change dialect (percent-decoding, length limits) underneath those queries.
 */
export function parseDatapointResourceAttributes(): Record<string, string> {
  const raw = process.env.OTEL_RESOURCE_ATTRIBUTES;
  if (!raw) return {};

  const attrs: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (key) attrs[key] = value;
  }
  return attrs;
}
