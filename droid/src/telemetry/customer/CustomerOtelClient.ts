/**
 * Customer telemetry client for CLI
 * Routes customer-facing telemetry to a separate OTLP endpoint
 *
 * The CLI ships telemetry over three coexisting paths, and this client owns
 * the last two:
 *
 * 1. `telemetry.factory.ai/api/ingest` — Factory's pre-existing logs and
 *    product metrics (`@factory/logging`, `telemetry/product`). Not OTLP and
 *    not touched by this client; it keeps running alongside the OTLP legs on
 *    purpose.
 * 2. Factory's OTLP collector — the `droid.*` metric catalog, metrics ONLY.
 *    Spans never route to this leg; traces are customer-owned data.
 *    Endpoint: `OTEL_CUSTOMER_ENDPOINT` over a built-in default.
 * 3. The organization's OTLP collector — the only sink that receives spans,
 *    plus metrics, in the org's configured `telemetry.format` (`legacy`
 *    today, `gen_ai.*` semconv under `genai`). Endpoint: the org-managed
 *    `telemetry.endpoint` setting, with `OTEL_TELEMETRY_ENDPOINT` /
 *    `OTEL_EXPORTER_OTLP_ENDPOINT` as fallbacks when the org leaves it
 *    unset. Without one, no trace pipeline exists at all.
 *
 * The env names read inverted (`OTEL_CUSTOMER_ENDPOINT` steers Factory's leg,
 * `OTEL_TELEMETRY_ENDPOINT` the organization's): "customer" predates the org
 * leg and refers to this client as a whole. Both names are wired into
 * existing deployments and harnesses, so they stay.
 *
 * Under Airgap Mode or a customer Prem deployment the Factory legs (2, and
 * path 1 gated elsewhere) are structurally absent: no Factory-bound exporter
 * is ever constructed. The organization's own leg (3) keeps running when a
 * distinct customer sink is configured, and the pipeline stays off entirely
 * when none is.
 */

import os from 'node:os';

import { type Meter, type Tracer } from '@opentelemetry/api';
import { AggregationTemporalityPreference } from '@opentelemetry/exporter-metrics-otlp-http';
import {
  type Resource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  PeriodicExportingMetricReader,
  MeterProvider,
} from '@opentelemetry/sdk-metrics';
import {
  BatchSpanProcessor,
  NodeTracerProvider,
} from '@opentelemetry/sdk-trace-node';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

import {
  CUSTOMER_TELEMETRY_FORMATS,
  TELEMETRY_METRIC_PREFIX_REGEX,
  UNRESOLVABLE_ENV_VAR_SIGIL_REGEX_SOURCE,
} from '@factory/common/settings';
import { ClientType, FactoryTelemetryConsent } from '@factory/common/shared';
import { logError, logException, logInfo, logWarn } from '@factory/logging';
import { ConsentGatedMetricExporter } from '@factory/logging/node';
import {
  expandSettingsEnvVarRefs,
  findUnresolvedEnvVarRefs,
  type OrgSettingsSourceRef,
} from '@factory/runtime/settings';
import { resolveFactoryOtlpEndpoint } from '@factory/utils/environment';

import { getDaemonMachineType, getRuntimeAuthConfig } from '@/environment';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import {
  ExitDestination,
  ExitEnvelopeKind,
} from '@/services/exitCourier/enums';
import type { CustomerSinkSource } from '@/services/exitCourier/types';
import { AGENT_TRACER_NAME } from '@/telemetry/agent/constants';
import { getFactoryTelemetryConsent } from '@/telemetry/consent';
import { AttributeEnhancingExporter } from '@/telemetry/customer/AttributeEnhancingExporter';
import {
  CUSTOMER_METER_NAME,
  HOST_ARCH_ATTRIBUTE,
  OS_TYPE_ATTRIBUTE,
  OS_VERSION_ATTRIBUTE,
  LEGACY_EVENTS_TRACER_NAME,
  TELEMETRY_GRANULARITY_RESOURCE_ATTRIBUTE,
} from '@/telemetry/customer/constants';
import { buildCustomerResource } from '@/telemetry/customer/customerResourceAttributes';
import { CustomerResourceMetricExporter } from '@/telemetry/customer/CustomerResourceMetricExporter';
import { CustomerResourceSpanExporter } from '@/telemetry/customer/CustomerResourceSpanExporter';
import { FactorySkillMetricExporter } from '@/telemetry/customer/FactorySkillMetricExporter';
import { FanOutExporter } from '@/telemetry/customer/FanOutExporter';
import { isAggregateGranularity } from '@/telemetry/customer/granularity';
import { MetricNamePrefixExporter } from '@/telemetry/customer/MetricNamePrefixExporter';
import { ScopeFilteringMetricExporter } from '@/telemetry/customer/ScopeFilteringMetricExporter';
import { ScopeRoutingSpanProcessor } from '@/telemetry/customer/ScopeRoutingSpanProcessor';
import type { CustomerTelemetryFormat } from '@/telemetry/customer/types';
import { GENAI_METER_NAME } from '@/telemetry/genai/constants';
import { GenAiSpanExporter } from '@/telemetry/genai/GenAiSpanExporter';
import type { GenAiSpanExporterOptions } from '@/telemetry/genai/types';
import {
  createSpoolableMetricExporter,
  createSpoolableTraceExporter,
} from '@/telemetry/spoolableOtlpExporters';
import { getTerminalInfo } from '@/utils/terminalInfo';

import type { TelemetrySettings } from '@factory/common/settings';
import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';
import type { SpanProcessor } from '@opentelemetry/sdk-trace-node';

interface CustomerOtelClientConfig {
  serviceName: ClientType;
  serviceVersion: string;
  /** Factory's own collector. Not configurable via managed settings. */
  endpoint: string;
  /** Headers for Factory's own collector. */
  headers: Record<string, string>;
  /** The organization's own OTLP sink, if configured via managed settings. */
  customerEndpoint?: string;
  customerHeaders: Record<string, string>;
  metricExportIntervalMs: number;
  enabled: boolean;
  /** When true, no Factory-bound exporter is ever constructed. */
  factoryTelemetryDisabled: boolean;
}

const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 60000; // 60 seconds
const DEFAULT_EXPORTER_TIMEOUT_MS = 10000; // 10 seconds

/** Convention the customer leg carries when nothing valid selects one. */
const DEFAULT_CUSTOMER_TELEMETRY_FORMAT: CustomerTelemetryFormat = 'legacy';

const CUSTOMER_TELEMETRY_FORMAT_VALUES: ReadonlySet<string> = new Set(
  CUSTOMER_TELEMETRY_FORMATS
);

function isCustomerTelemetryFormat(
  value: unknown
): value is CustomerTelemetryFormat {
  return (
    typeof value === 'string' && CUSTOMER_TELEMETRY_FORMAT_VALUES.has(value)
  );
}

/**
 * Resolve the customer telemetry endpoint. Org-managed settings win over the
 * environment so a developer's shell cannot redirect the organization's sink.
 * Env priority: OTEL_TELEMETRY_ENDPOINT > OTEL_EXPORTER_OTLP_ENDPOINT
 */
function resolveCustomerEndpoint(
  managed: TelemetrySettings | undefined
): string | undefined {
  if (managed?.endpoint) return expandSettingsEnvVarRefs(managed.endpoint);
  return (
    process.env.OTEL_TELEMETRY_ENDPOINT ||
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  );
}

/** Parse an OTLP `key=value,key=value` header string. */
export function parseHeaderString(raw?: string): Record<string, string> {
  if (!raw) return {};

  const headers: Record<string, string> = {};
  try {
    raw.split(',').forEach((pair) => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) return;
      const key = pair.slice(0, eqIdx);
      const value = pair.slice(eqIdx + 1);
      if (key && value) {
        headers[key.trim()] = value.trim();
      }
    });
  } catch (error) {
    logException(error, '[CustomerOtelClient] Failed to parse headers');
  }
  return headers;
}

/**
 * Resolve customer telemetry headers. Org-managed settings win over the
 * environment; `${VAR}` references in managed values are expanded against the
 * local environment so the credential itself need not live in Factory's
 * control plane.
 * Env priority: OTEL_TELEMETRY_HEADERS > OTEL_EXPORTER_OTLP_HEADERS
 */
function resolveCustomerHeaders(
  managed: TelemetrySettings | undefined
): Record<string, string> {
  if (managed?.headers) {
    return Object.fromEntries(
      Object.entries(managed.headers).map(([key, value]) => [
        key,
        expandSettingsEnvVarRefs(value),
      ])
    );
  }
  // An org-pinned endpoint never picks up headers from the developer's
  // environment: OTEL_EXPORTER_OTLP_HEADERS is a standard OTel variable that
  // may carry credentials for unrelated tooling, which must not be shipped to
  // the org's collector. Machine-local values belong in `${VAR}` references
  // inside the managed headers instead.
  if (managed?.endpoint) {
    return {};
  }
  return parseHeaderString(
    process.env.OTEL_TELEMETRY_HEADERS || process.env.OTEL_EXPORTER_OTLP_HEADERS
  );
}

/**
 * Resolve the metric export interval in milliseconds. Org-managed settings win
 * over OTEL_METRIC_EXPORT_INTERVAL, which wins over the default 60s flush.
 */
function resolveExportInterval(managed: TelemetrySettings | undefined): number {
  if (managed?.metricExportIntervalMs) return managed.metricExportIntervalMs;
  const raw = process.env.OTEL_METRIC_EXPORT_INTERVAL;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_METRIC_EXPORT_INTERVAL_MS;
}

/**
 * Factory telemetry gate: denied telemetry consent, then the deployment from
 * the runtime auth config, with a caller-chosen fallback for contexts where
 * that config is not initialized (some unit tests). A leg built while consent
 * is unknown drops its exports until consent is allowed.
 */
function readFactoryTelemetryDisabled(fallback: boolean): boolean {
  if (getFactoryTelemetryConsent() === FactoryTelemetryConsent.Denied) {
    return true;
  }
  try {
    const config = getRuntimeAuthConfig();
    return (
      config.airgapEnabled === true ||
      config.deployment?.kind === 'customer-prem'
    );
  } catch {
    return fallback;
  }
}

/**
 * Resolve whether the pipeline runs. When Factory telemetry is disabled,
 * only the organization's own collector may receive exports, so without one
 * the pipeline stays off no matter what the switches say. The org-managed
 * master switch then wins over OTEL_CUSTOMER_ENABLED in both directions.
 * When the org leaves it unset, this resorts to env vars.
 */
function resolveEnabled(
  managed: TelemetrySettings | undefined,
  noPermittedSink: boolean
): boolean {
  if (noPermittedSink) return false;
  if (managed?.enabled !== undefined) return managed.enabled;
  return process.env.OTEL_CUSTOMER_ENABLED === 'true';
}

/**
 * Which telemetry convention the customer leg carries. The org-managed
 * `telemetry.format` is authoritative; OTEL_TELEMETRY_FORMAT applies only
 * when the org leaves the field unset. Anything unrecognized resolves to
 * `legacy`, so a typo can never switch an organization onto an experimental
 * surface. Factory's leg is unaffected by this value.
 *
 * `legacy` additionally requires a distinct customer sink and `user`
 * granularity to actually route the legacy event spans; `initializeTraces`
 * enforces that.
 */
function resolveTelemetryFormat(
  managed: TelemetrySettings | undefined
): CustomerTelemetryFormat {
  const fromOrg = managed?.format;
  // An org that set the field gets a control-plane answer, valid or not: a
  // stale or schema-bypassing value falling through to the developer's shell
  // env would let OTEL_TELEMETRY_FORMAT switch the org's surface.
  if (fromOrg !== undefined) {
    return isCustomerTelemetryFormat(fromOrg)
      ? fromOrg
      : DEFAULT_CUSTOMER_TELEMETRY_FORMAT;
  }
  const fromEnv = process.env.OTEL_TELEMETRY_FORMAT?.trim().toLowerCase();
  if (isCustomerTelemetryFormat(fromEnv)) return fromEnv;
  return DEFAULT_CUSTOMER_TELEMETRY_FORMAT;
}

let hasWarnedInvalidMetricPrefix = false;

/**
 * Prefix for metric names on the customer leg, or undefined for none. The
 * org-managed `telemetry.metricPrefix` is authoritative;
 * OTEL_TELEMETRY_METRIC_PREFIX applies only when the org leaves it unset. An
 * invalid value from either source exports unprefixed names rather than
 * names the collector may reject, and an org value, including the empty
 * string that clears a saved prefix, never falls through to the env,
 * mirroring {@link resolveTelemetryFormat}. Only the character rule is
 * checked here: the schema's length cap is write policy that may be raised.
 */
function resolveMetricPrefix(
  managed: TelemetrySettings | undefined
): string | undefined {
  const fromOrg = managed?.metricPrefix;
  const source = fromOrg !== undefined ? 'org' : 'env';
  const prefix = fromOrg ?? process.env.OTEL_TELEMETRY_METRIC_PREFIX?.trim();
  if (!prefix) return undefined;
  if (TELEMETRY_METRIC_PREFIX_REGEX.test(prefix)) return prefix;
  if (!hasWarnedInvalidMetricPrefix) {
    hasWarnedInvalidMetricPrefix = true;
    logWarn(
      '[CustomerOtelClient] Ignoring invalid customer metric prefix: it must start with a letter and contain only letters, digits, "_", ".", "-" or "/".',
      { source }
    );
  }
  return undefined;
}

/**
 * Where the CLI's model calls go, for `server.address` / `server.port` on
 * mapped chat spans. Host and port are separate semconv keys, so the port is
 * split off rather than left on the address, and an implicit one (the
 * scheme's default) is left unstamped.
 *
 * Best effort: the runtime auth config is not initialized in every context
 * and its value is not guaranteed to be a URL, and missing attributes cost
 * one dimension where a throw would abort telemetry initialization.
 */
function resolveModelServerOptions(): GenAiSpanExporterOptions {
  try {
    const url = new URL(getRuntimeAuthConfig().apiBaseUrl);
    return {
      serverAddress: url.hostname,
      serverPort: url.port === '' ? undefined : Number(url.port),
    };
  } catch {
    return {};
  }
}

// Read at module load: release builds define FACTORY_ENV at bundle time.
const IS_PRODUCTION_BUILD = process.env.FACTORY_ENV === 'production';

/** Factory's own collector, which takes the `droid.*` metric catalog. */
export function resolveFactoryCollectorEndpoint(): string {
  return resolveFactoryOtlpEndpoint({
    isProduction: IS_PRODUCTION_BUILD,
    factoryEndpoint: process.env.OTEL_CUSTOMER_ENDPOINT,
  });
}

/**
 * The OTLP exporters read these on their own at construction and merge them
 * into every request underneath the configured headers, with no opt-out
 * (`getStaticHeadersFromEnv` in `@opentelemetry/otlp-exporter-base`). That
 * channel bypasses `resolveCustomerHeaders` entirely, so with an org-pinned
 * sink a credential sitting in the developer's shell for unrelated tooling
 * would ride along to the org's collector.
 */
const OTLP_HEADER_ENV_VARS = [
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
] as const;

/**
 * Runs `build` with {@link OTLP_HEADER_ENV_VARS} unset, restoring them
 * afterwards. The exporters capture the env headers synchronously in their
 * constructors, so suppressing them around construction closes the channel
 * for the exporter's whole lifetime.
 */
function withOtlpHeaderEnvSuppressed<T>(build: () => T): T {
  const saved = OTLP_HEADER_ENV_VARS.map(
    (key) => [key, process.env[key]] as const
  );
  for (const key of OTLP_HEADER_ENV_VARS)
    getOwnedProcessHost().setEnv(key, undefined);
  try {
    return build();
  } finally {
    for (const [key, value] of saved) {
      if (value !== undefined) getOwnedProcessHost().setEnv(key, value);
    }
  }
}

export function getMetricsUrl(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, '')}/v1/metrics`;
}

export function getTracesUrl(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, '')}/v1/traces`;
}

/**
 * Canonical form for deciding whether two OTLP URLs are the same sink. The
 * exporter normalizes the URL it is handed, so a raw string comparison calls
 * `https://Host:443/x/../v1/traces` distinct from `https://host/v1/traces`
 * and double-exports to one collector. Unparseable input falls back to the
 * raw string; `isCustomerSinkUsable` already rejects those endpoints.
 *
 * Userinfo is stripped before comparing: the OTLP HTTP transport builds its
 * request from hostname/port/path and discards credentials embedded in the
 * URL, so `https://user@<factory-host>` delivers to Factory's collector and
 * must not count as a distinct sink. Percent-encoded path segments that alias
 * only after server-side decoding stay outside URL equality; accepted
 * residual of comparing by URL rather than by connection.
 */
function canonicalSinkUrl(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  parsed.username = '';
  parsed.password = '';
  return parsed.toString();
}

/**
 * Whether two endpoints resolve to the same collector. Compared through one
 * derived signal URL so dot segments normalize against a full path; both
 * signal suffixes would answer identically.
 */
function isSameSink(endpoint: string, otherEndpoint: string): boolean {
  return (
    canonicalSinkUrl(getTracesUrl(endpoint)) ===
    canonicalSinkUrl(getTracesUrl(otherEndpoint))
  );
}

/**
 * Whether the customer endpoint is a sink of its own. One that resolves to
 * Factory's collector never gets an exporter of its own, so when Factory
 * telemetry is disabled it counts as no sink at all. Every same-sink decision
 * goes through here so the constructor, the pipeline builders, enable(), and
 * {@link resolveCustomerExportSink} cannot drift.
 */
function hasDistinctCustomerSink(
  customerEndpoint: string | undefined,
  factoryEndpoint: string | undefined
): boolean {
  if (customerEndpoint === undefined) return false;
  return !factoryEndpoint || !isSameSink(customerEndpoint, factoryEndpoint);
}

/**
 * Whether the resolved customer sink is safe to hand to the OTLP exporters.
 *
 * A reference that was never provisioned on the machine survives expansion as a
 * literal `${VAR}`, and left alone it fails in two invisible ways: in the
 * endpoint it throws out of the exporter constructor, aborting init and taking
 * Factory's own telemetry down with it; in a header it ships as the credential
 * and the customer's collector quietly rejects every batch. The admin who
 * misconfigured it sees neither, so refuse just the customer sink and say so.
 *
 * Reports instead of throwing, unlike the bedrock and MCP guards: those fail one
 * model or one server, whereas anything thrown from here aborts telemetry
 * initialization wholesale, including Factory's own pipeline.
 *
 * Values are never logged (headers carry credentials); the variable names are
 * the actionable part, and naming a variable discloses nothing.
 */
function isCustomerSinkUsable(
  endpoint: string | undefined,
  headers: Record<string, string>
): boolean {
  // No endpoint means no customer sink: the headers are never used, so there
  // is nothing to validate and no sink to report as disabled.
  if (endpoint === undefined) return true;

  // Header KEYS are scanned too: keys are never expanded (the schema
  // documents `${VAR}` references for values), so a reference in a key can
  // only reach the wire as a literal `${VAR}` header name, which Node rejects
  // per batch (ERR_INVALID_HTTP_TOKEN) with nothing but a diag-level log.
  const unresolved = findUnresolvedEnvVarRefs({
    endpoint,
    ...Object.fromEntries(
      Object.entries(headers).flatMap(([key, value]) => [
        [`headers key "${key}"`, key],
        [`headers.${key}`, value],
      ])
    ),
  });
  if (unresolved.length > 0) {
    logError(
      '[CustomerOtelClient] Customer telemetry DISABLED: the configured endpoint or headers reference environment variables that are not set on this machine. Set them (via MDM or the shell) or remove the references.',
      {
        missing: unresolved.map((ref) => ref.envVar),
        keys: unresolved.map((ref) => ref.field),
      }
    );
    return false;
  }

  // Endpoint only: a malformed reference is not matched by the grammar above, and
  // WHATWG URL parsing accepts `${1BAD}` as a hostname, so nothing else here would
  // stop it exporting to that literal host forever. `OtlpEndpointSchema` rejects
  // these on write, making this the backstop for a value that reached the machine
  // by some other route. Not applied to headers, where a literal `$` is plausible
  // inside a credential.
  if (new RegExp(UNRESOLVABLE_ENV_VAR_SIGIL_REGEX_SOURCE).test(endpoint)) {
    logError(
      '[CustomerOtelClient] Customer telemetry DISABLED: the configured endpoint contains a variable reference that can never resolve.',
      { reason: 'malformed-env-var-reference' }
    );
    return false;
  }

  // Same rule as the write-time schema: a query or fragment would swallow the
  // appended `/v1/metrics` / `/v1/traces` path and misroute every batch. An
  // env-sourced endpoint never passes through the schema, and a reference can
  // smuggle a delimiter in through its value, so the runtime refuses it too.
  if (endpoint.includes('?') || endpoint.includes('#')) {
    logError(
      '[CustomerOtelClient] Customer telemetry DISABLED: the configured endpoint must not contain a query or fragment.',
      { reason: 'query-or-fragment' }
    );
    return false;
  }

  // The derived signal URLs are what reach the exporters, so they are what has
  // to be parseable -- appending a path can turn an endpoint the OTLP exporter
  // would have tolerated into one it rejects.
  if (
    !(
      URL.canParse(getMetricsUrl(endpoint)) &&
      URL.canParse(getTracesUrl(endpoint))
    )
  ) {
    logError(
      '[CustomerOtelClient] Customer telemetry DISABLED: the configured endpoint does not form a valid OTLP URL.',
      { reason: 'unparseable-endpoint' }
    );
    return false;
  }

  // http/https only. The OTLP HTTP transport dispatches from hostname/port/
  // path regardless of the configured scheme, so `ftp://<factory-host>` would
  // pass the same-sink comparison as distinct while delivering to Factory's
  // collector — the one destination that comparison exists to protect.
  const { protocol } = new URL(getTracesUrl(endpoint));
  if (protocol !== 'http:' && protocol !== 'https:') {
    logError(
      '[CustomerOtelClient] Customer telemetry DISABLED: the configured endpoint must be an http or https URL.',
      { reason: 'unsupported-scheme' }
    );
    return false;
  }

  return true;
}

/**
 * The customer collector and its headers, or undefined without a usable
 * one.
 */
function resolveCustomerSink(
  managed: TelemetrySettings | undefined
): { endpoint: string; headers: Record<string, string> } | undefined {
  const endpoint = resolveCustomerEndpoint(managed);
  if (endpoint === undefined) return undefined;
  const headers = resolveCustomerHeaders(managed);
  return isCustomerSinkUsable(endpoint, headers)
    ? { endpoint, headers }
    : undefined;
}

/**
 * Where a customer batch may be sent under `managed`: the sink
 * {@link resolveCustomerSink} resolves, and nowhere when the organization
 * has switched telemetry off or when that sink resolves to Factory's
 * collector, which counts as no customer sink. The exit courier resolves it
 * at delivery for what an exiting process spooled, so no collector
 * credential is written to disk.
 */
export function resolveCustomerExportSink(
  managed: TelemetrySettings | undefined
): ReturnType<typeof resolveCustomerSink> {
  if (managed?.enabled === false) return undefined;
  const sink = resolveCustomerSink(managed);
  return hasDistinctCustomerSink(
    sink?.endpoint,
    resolveFactoryCollectorEndpoint()
  )
    ? sink
    : undefined;
}

/**
 * What configures the sink {@link resolveCustomerSink} resolves from
 * `managed`: the source of the org settings holding that block, null when
 * nothing names it, or the environment without one. A request spooled at
 * exit is sealed with it, and delivered only where it resolves the same.
 */
export function resolveCustomerSinkSource(
  managed: TelemetrySettings | undefined,
  orgSettingsSource: OrgSettingsSourceRef | null
): CustomerSinkSource | null {
  return managed ? orgSettingsSource : { kind: 'environment' };
}

/**
 * Build the OTEL resource attributes shared by all customer signals.
 * Includes host/OS/terminal context so downstream audit pipelines can
 * attribute activity to a machine without reading session files off the
 * endpoint. These values are process-static, so they live on the resource
 * rather than being repeated on every span/metric.
 */
export function buildResourceAttributes(
  serviceName: string,
  serviceVersion: string
): Record<string, string> {
  return {
    [ATTR_SERVICE_NAME]: serviceName,
    [ATTR_SERVICE_VERSION]: serviceVersion,
    [OS_TYPE_ATTRIBUTE]: process.platform,
    [OS_VERSION_ATTRIBUTE]: os.release(),
    [HOST_ARCH_ATTRIBUTE]: process.arch,
    'terminal.type': getTerminalInfo().name,
  };
}

/**
 * What the customer trace leg carries, as decided when the pipeline is built:
 *
 * - `none`: no customer sink, or one that resolves to Factory's collector.
 * - `metrics-only`: a customer sink that receives metrics but no spans.
 * - `legacy-event-spans`: the legacy event spans, the `legacy` format's surface.
 * - `gen_ai-agent-trace`: the agent trace projected onto the GenAI conventions.
 *
 * One field rather than a flag per surface, so the content gates and the log
 * line cannot describe different pipelines.
 */
type CustomerTraceSurface =
  | 'none'
  | 'metrics-only'
  | 'legacy-event-spans'
  | 'gen_ai-agent-trace';

/**
 * CustomerOtelClient - OpenTelemetry client for customer-facing metrics and traces
 * Uses separate configuration from system telemetry to route to customer-specific sink
 */
export class CustomerOtelClient {
  private config: CustomerOtelClientConfig;

  private managedTelemetry: TelemetrySettings | undefined;

  /** {@link resolveCustomerSinkSource} of what this client was built on. */
  private readonly sinkSource: CustomerSinkSource | null;

  private meterProvider: MeterProvider | null = null;

  private tracerProvider: NodeTracerProvider | null = null;

  /** Set by {@link initializeTraces}; see {@link CustomerTraceSurface}. */
  private customerTraceSurface: CustomerTraceSurface = 'none';

  /** Set by {@link initializeMetrics}; see {@link hasGenAiMetricLeg}. */
  private genAiMetricLeg = false;

  /**
   * The organization's own sink when it is configured and does not resolve to
   * Factory's collector. Spans from this customer pipeline never route to
   * Factory, so a customer endpoint that resolves to it counts as no customer
   * sink at all. Both pipelines branch on this one predicate rather than each
   * spelling it out, so the metric and trace legs cannot disagree about what
   * counts as distinct.
   */
  private get distinctCustomerEndpoint(): string | undefined {
    const { customerEndpoint, endpoint } = this.config;
    return hasDistinctCustomerSink(customerEndpoint, endpoint)
      ? customerEndpoint
      : undefined;
  }

  /**
   * @param managedTelemetry - Org-managed sink configuration, which takes
   * precedence over the OTEL_* environment variables. Callers must source this
   * from the Org settings level only (see
   * `SettingsService.getOrgTelemetrySettings`), never from merged settings.
   * @param orgSettingsSource - The source of those org settings, from the
   * same read; null when nothing names it.
   */
  constructor(
    managedTelemetry?: TelemetrySettings,
    orgSettingsSource: OrgSettingsSourceRef | null = null
  ) {
    this.sinkSource = resolveCustomerSinkSource(
      managedTelemetry,
      orgSettingsSource
    );
    const factoryTelemetryDisabled = readFactoryTelemetryDisabled(false);

    // Resolved once here rather than per-exporter: the customer sink is read
    // from several places during init, and re-reading process.env each time
    // let the configuration drift mid-initialization. Validating here too means
    // the three exporter construction sites downstream cannot throw on a bad
    // endpoint, so a misconfigured customer sink can never abort init and take
    // Factory's own telemetry with it.
    const factoryEndpoint = resolveFactoryCollectorEndpoint();
    const customerSink = resolveCustomerSink(managedTelemetry);
    const noPermittedSink =
      factoryTelemetryDisabled &&
      !hasDistinctCustomerSink(customerSink?.endpoint, factoryEndpoint);

    this.config = {
      serviceName: ClientType.CLI,
      serviceVersion: process.env.CLI_VERSION || 'unknown',
      endpoint: factoryEndpoint,
      headers: parseHeaderString(process.env.OTEL_CUSTOMER_HEADERS),
      customerEndpoint: customerSink?.endpoint,
      customerHeaders: customerSink?.headers ?? {},
      metricExportIntervalMs: resolveExportInterval(managedTelemetry),
      enabled: resolveEnabled(managedTelemetry, noPermittedSink),
      factoryTelemetryDisabled,
    };
    this.managedTelemetry = managedTelemetry;

    if (managedTelemetry) {
      // Key names only: header values carry collector credentials.
      logInfo('[CustomerOtelClient] Using org-managed telemetry settings', {
        keys: Object.keys(managedTelemetry.headers ?? {}),
      });
    }

    if (this.config.enabled) {
      this.init();
    } else if (noPermittedSink) {
      logInfo(
        '[CustomerOtelClient] Factory telemetry is disabled and no distinct customer collector is configured; OTEL client disabled'
      );
    } else {
      logInfo('[CustomerOtelClient] OTEL client is disabled');
    }
  }

  /**
   * Processor for the organization's own collector, the only sink that
   * receives spans verbatim and the only one allowed to see message content.
   * `customerResource` re-stamps the batch with execution machine type and
   * any operator resource attributes. Under the `genai` format the agent trace is
   * projected onto the GenAI conventions on the way out.
   */
  private static buildCustomerTraceProcessor(
    url: string,
    headers: Record<string, string>,
    customerResource: Resource | undefined,
    format: CustomerTelemetryFormat,
    source: CustomerSinkSource | null
  ): BatchSpanProcessor {
    let exporter = createSpoolableTraceExporter(
      { url, headers, timeoutMillis: DEFAULT_EXPORTER_TIMEOUT_MS },
      {
        kind: ExitEnvelopeKind.CustomerHttp,
        destination: ExitDestination.CustomerTraces,
        source,
      }
    );
    // Resource re-stamp innermost, GenAI mapping around it: the mapper falls
    // back to the raw span when a projection throws, and the re-stamp has to
    // hold for that span too.
    if (customerResource) {
      exporter = new CustomerResourceSpanExporter(exporter, customerResource);
    }
    if (format === 'genai') {
      exporter = new GenAiSpanExporter(exporter, resolveModelServerOptions());
    }
    return new BatchSpanProcessor(exporter);
  }

  /**
   * Initialize the customer telemetry client
   */
  private init(): void {
    this.customerTraceSurface = 'none';
    this.genAiMetricLeg = false;
    // Resolved before either pipeline is built: both legs route by it, and
    // metrics are initialized first.
    const format = resolveTelemetryFormat(this.managedTelemetry);

    if (!this.config.enabled) {
      logInfo('[CustomerOtelClient] Customer telemetry disabled');
      return;
    }

    if (this.config.factoryTelemetryDisabled) {
      logInfo(
        '[CustomerOtelClient] Factory telemetry is disabled; exporting to the organization collector only'
      );
    }

    try {
      const attributes = buildResourceAttributes(
        this.config.serviceName,
        this.config.serviceVersion
      );
      // Marks the whole pipeline, both sinks: it says what the batch omits, not
      // who it is about.
      if (isAggregateGranularity(this.managedTelemetry)) {
        attributes[TELEMETRY_GRANULARITY_RESOURCE_ATTRIBUTE] = 'aggregate';
      }
      const resource = resourceFromAttributes(attributes);
      const customerResource = buildCustomerResource(
        resource,
        this.managedTelemetry,
        getDaemonMachineType()
      );

      const buildPipelines = (): void => {
        this.initializeMetrics(resource, customerResource, format);
        this.initializeTraces(resource, customerResource, format);
      };
      // With an org-pinned sink, the developer's environment must not inject
      // headers into the org's collector, so the exporters are built with the
      // OTLP header env vars suppressed. Env-only setups keep the exporters'
      // native env reading: there the sink is the developer's own.
      if (this.managedTelemetry?.endpoint) {
        withOtlpHeaderEnvSuppressed(buildPipelines);
      } else {
        buildPipelines();
      }
      logInfo('[CustomerOtelClient] Initialized successfully');
    } catch (error) {
      logException(error, '[CustomerOtelClient] Failed to initialize');
      // Don't throw - gracefully degrade
    }
  }

  /**
   * Initialize metrics provider
   * Note: Does NOT set global provider - keeps metrics isolated
   */
  private initializeMetrics(
    resource: Resource,
    customerResource: Resource | undefined,
    format: CustomerTelemetryFormat
  ): void {
    if (!this.config.enabled) return;

    const exporters: PushMetricExporter[] = [];

    // Factory-bound exporters are structurally absent in customer deployments
    // and Airgap Mode; organization-owned exporters remain independent.
    if (!this.config.factoryTelemetryDisabled) {
      const factoryExporter = createSpoolableMetricExporter(
        {
          url: getMetricsUrl(this.config.endpoint),
          headers: this.config.headers || {},
          timeoutMillis: DEFAULT_EXPORTER_TIMEOUT_MS,
          // Use delta temporality so each export only sends NEW metric values,
          // not cumulative totals. Prevents re-sending same commits/PRs repeatedly.
          temporalityPreference: AggregationTemporalityPreference.DELTA,
        },
        {
          kind: ExitEnvelopeKind.Http,
          destination: ExitDestination.FactoryMetrics,
        }
      );

      // Factory's catalog is frozen on the `droid.*` mirror, so its leg drops
      // the GenAI scope in every format: enabling `genai` for an organization
      // must leave what Factory receives byte-identical.
      exporters.push(
        new ScopeFilteringMetricExporter(
          new ConsentGatedMetricExporter(
            new FactorySkillMetricExporter(factoryExporter),
            getFactoryTelemetryConsent
          ),
          [GENAI_METER_NAME]
        )
      );
    }
    // Customer exporter (opt-in via org-managed telemetry settings, or
    // OTEL_TELEMETRY_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT)
    const customerEndpoint = this.distinctCustomerEndpoint;
    if (customerEndpoint) {
      const customerExporter = createSpoolableMetricExporter(
        {
          url: getMetricsUrl(customerEndpoint),
          headers: this.config.customerHeaders,
          timeoutMillis: DEFAULT_EXPORTER_TIMEOUT_MS,
          temporalityPreference: AggregationTemporalityPreference.DELTA,
        },
        {
          kind: ExitEnvelopeKind.CustomerHttp,
          destination: ExitDestination.CustomerMetrics,
          source: this.sinkSource,
        }
      );
      // The two surfaces replace each other rather than stack: `genai` swaps
      // the `droid.*` mirror for `gen_ai.*`. The `legacy` exclusion is
      // defensive — nothing initializes the GenAI recorder in that format.
      const genAiFormat = format === 'genai';
      const metricPrefix = resolveMetricPrefix(this.managedTelemetry);
      const namedCustomerExporter = metricPrefix
        ? new MetricNamePrefixExporter(customerExporter, metricPrefix)
        : customerExporter;
      exporters.push(
        new ScopeFilteringMetricExporter(
          customerResource
            ? new CustomerResourceMetricExporter(
                namedCustomerExporter,
                customerResource,
                { managedTelemetry: this.managedTelemetry }
              )
            : namedCustomerExporter,
          genAiFormat ? [CUSTOMER_METER_NAME] : [GENAI_METER_NAME]
        )
      );
      this.genAiMetricLeg = genAiFormat;
      logInfo('[CustomerOtelClient] Customer OTLP endpoint configured', {
        state: format,
      });
    } else if (this.config.customerEndpoint) {
      logInfo(
        '[CustomerOtelClient] Customer OTLP endpoint matches Factory endpoint; skipping duplicate exporter'
      );
    }

    // Defensive backstop with no live path today: when the Factory leg is
    // disabled, the constructor and enable() require a distinct customer sink.
    if (exporters.length === 0) {
      logInfo('[CustomerOtelClient] No metric exporter leg; metrics disabled');
      return;
    }

    // Enhancement sits above the fan-out rather than on each leg: the auth,
    // session and model lookups plus the ResourceMetrics rebuild are per
    // batch, and its stamps belong on both legs. What is customer-bound —
    // the resource re-stamp and the OTEL_RESOURCE_ATTRIBUTES datapoint
    // spread — stays per leg, below the split.
    const metricReader = new PeriodicExportingMetricReader({
      exporter: new AttributeEnhancingExporter(new FanOutExporter(exporters), {
        managedTelemetry: this.managedTelemetry,
      }),
      exportIntervalMillis: this.config.metricExportIntervalMs,
    });

    this.meterProvider = new MeterProvider({
      resource,
      readers: [metricReader],
    });

    // Do NOT set global provider - we want separate providers for customer vs system telemetry
  }

  /**
   * Initialize the trace provider. Spans are customer-only data: Factory's
   * collector receives metrics alone, so the provider exists only when the
   * organization configured a distinct sink of its own. Its one processor is
   * pinned to the scope the format selects — the legacy event spans under
   * the default `legacy`, the agent trace projected onto the GenAI
   * conventions under `genai`, and no spans at all under `legacy` with
   * aggregate granularity. Without a distinct customer sink no provider is
   * built, every tracer accessor answers null, and no span (message content
   * included) is ever recorded.
   */
  private initializeTraces(
    resource: Resource,
    customerResource: Resource | undefined,
    format: CustomerTelemetryFormat
  ): void {
    if (!this.config.enabled) return;

    const legacyFormat = format === 'legacy';

    const customerEndpoint = this.distinctCustomerEndpoint;
    if (!customerEndpoint) {
      logInfo('[CustomerOtelClient] Customer traces disabled', {
        state: format,
        surface: this.customerTraceSurface,
        reason: this.config.customerEndpoint
          ? 'customer-endpoint-matches-factory'
          : 'no-customer-otlp-endpoint',
      });
      return;
    }
    if (legacyFormat && isAggregateGranularity(this.managedTelemetry)) {
      // The legacy event spans are per-user by construction, so the customer
      // leg carries no spans at all, which keeps message content unwritten.
      this.customerTraceSurface = 'metrics-only';
      logInfo(
        '[CustomerOtelClient] Customer telemetry is metrics-only: aggregate granularity suppresses the legacy event spans, which are per-user by construction',
        { state: format, surface: this.customerTraceSurface }
      );
      return;
    }

    this.customerTraceSurface = legacyFormat
      ? 'legacy-event-spans'
      : 'gen_ai-agent-trace';
    // The scope pin keeps the format's other surface out of the org's
    // collector. The format-gated tracer accessors mean the other scope
    // should never record at all; the pin holds even if one does. With one
    // leg left, the pin and the per-span resource re-stamp could collapse
    // into provider-level config, but they stay as a deliberate second line:
    // tracer gating is easy to regress, and the pin caps what a regression
    // can export.
    const spanProcessors: SpanProcessor[] = [
      new ScopeRoutingSpanProcessor(
        CustomerOtelClient.buildCustomerTraceProcessor(
          getTracesUrl(customerEndpoint),
          this.config.customerHeaders,
          customerResource,
          format,
          this.sinkSource
        ),
        legacyFormat ? LEGACY_EVENTS_TRACER_NAME : AGENT_TRACER_NAME
      ),
    ];
    // No content verdict here: `isSpanContentEnabled` is read at every
    // content write because remote flags settle after telemetry starts, so
    // an init-time verdict could be wrong in both directions.
    logInfo('[CustomerOtelClient] Customer trace exporter configured', {
      state: format,
      surface: this.customerTraceSurface,
    });

    this.tracerProvider = new NodeTracerProvider({
      resource,
      spanProcessors,
    });
  }

  /**
   * Meter for one of the two scopes this pipeline routes. Narrowed to those:
   * both legs filter by scope name, and a scope neither filter knows would
   * export unfiltered to Factory's collector as well as the customer's. Widen
   * only together with the filters.
   *
   * @returns Meter instance or null if not initialized/disabled
   */
  public getMeter(
    name: typeof CUSTOMER_METER_NAME | typeof GENAI_METER_NAME
  ): Meter | null {
    if (!this.config.enabled || !this.meterProvider) {
      return null;
    }
    return this.meterProvider.getMeter(name, this.config.serviceVersion);
  }

  /**
   * Tracer for the agent trace, the trace this client is built around. Spans
   * route to the organization's own collector alone — this customer
   * pipeline's Factory leg carries no spans; the separate Factory tracing
   * client owns its content-free mirror. This is non-null only where the
   * customer agent trace actually exports: the `genai` format with a distinct
   * customer sink. Everywhere
   * else (no sink, or the `legacy` format, whose customer leg carries the
   * event spans instead) it answers null, which makes every span helper a
   * no-op instead of building spans nothing exports. Scoped to the agent
   * trace by construction; the one sanctioned second scope is
   * {@link getLegacyEventTracer}.
   */
  public getAgentTracer(): Tracer | null {
    if (
      !this.config.enabled ||
      !this.tracerProvider ||
      this.customerTraceSurface !== 'gen_ai-agent-trace'
    ) {
      return null;
    }
    return this.tracerProvider.getTracer(
      AGENT_TRACER_NAME,
      this.config.serviceVersion
    );
  }

  /**
   * Tracer for the legacy event spans, the customer leg's default surface.
   * Non-null only where they actually route: `legacy` format, a distinct
   * customer sink, and `user` granularity. Null in every other
   * configuration, which makes each `CustomerEvents` emitter a no-op.
   */
  public getLegacyEventTracer(): Tracer | null {
    if (
      !this.config.enabled ||
      !this.tracerProvider ||
      this.customerTraceSurface !== 'legacy-event-spans'
    ) {
      return null;
    }
    return this.tracerProvider.getTracer(
      LEGACY_EVENTS_TRACER_NAME,
      this.config.serviceVersion
    );
  }

  /**
   * Whether the customer leg is routing the legacy event spans. Recorded
   * where `initializeTraces` picks that leg's scope rather than re-derived,
   * so it cannot disagree with the pipeline that was built. While true, the
   * customer leg carries the legacy event spans and not the agent trace; the
   * Factory leg is unaffected.
   */
  public isLegacyEventSpansActive(): boolean {
    return this.customerTraceSurface === 'legacy-event-spans';
  }

  /**
   * Whether the `gen_ai.*` metric scope reaches a sink. Recorded on the one
   * branch that keeps that scope — a customer-owned metric leg under the
   * `genai` format — rather than re-derived, so it cannot disagree with the
   * pipeline that was built. Gates the GenAI instruments: everywhere else the
   * scope is filtered out of both legs, so recording it would reach nobody.
   */
  public hasGenAiMetricLeg(): boolean {
    return this.genAiMetricLeg;
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public isAggregateGranularity(): boolean {
    return isAggregateGranularity(this.managedTelemetry);
  }

  /**
   * Whether the AGENT TRACE reaches a customer-owned sink that is not
   * Factory's. Gates message content on agent-trace spans: without such a leg,
   * content has nowhere to go that Factory cannot read, so it is never
   * written. The `legacy` format therefore reports false even with a customer
   * sink configured — that leg carries the legacy event spans instead, whose
   * own content gate is {@link getLegacyEventTracer} plus the shared opt-in.
   *
   * Recorded where `initializeTraces` decides which scope the customer
   * processor carries rather than re-derived from the endpoints, so it can
   * never disagree with the pipeline that was built.
   */
  public hasDistinctCustomerTraceSink(): boolean {
    return this.customerTraceSurface === 'gen_ai-agent-trace';
  }

  public enable(): void {
    // Re-resolved rather than trusting the constructor: a client built before
    // the runtime auth config initialized must not stand up Factory legs on a
    // late enable() in a deployment that disables Factory telemetry.
    const factoryTelemetryDisabled = readFactoryTelemetryDisabled(
      this.config.factoryTelemetryDisabled
    );

    if (
      factoryTelemetryDisabled &&
      !hasDistinctCustomerSink(
        this.config.customerEndpoint,
        this.config.endpoint
      )
    ) {
      logInfo(
        '[CustomerOtelClient] Factory telemetry is disabled and no distinct customer collector is configured; enable() ignored'
      );
      return;
    }

    if (this.managedTelemetry?.enabled === false) {
      logInfo(
        '[CustomerOtelClient] Telemetry disabled by org settings; enable() ignored'
      );
      return;
    }

    if (this.config.enabled && this.meterProvider) {
      logInfo('[CustomerOtelClient] OTEL already enabled');
      return;
    }

    logInfo('[CustomerOtelClient] Enabling OTEL');
    // Written only on the build path so the flag always describes the
    // pipeline that exists, never one an early return refused to build.
    this.config.factoryTelemetryDisabled = factoryTelemetryDisabled;
    this.config.enabled = true;
    this.init();
  }

  /**
   * Force flush all pending metrics immediately
   * Useful for testing or before shutdown
   */
  public async forceFlush(): Promise<void> {
    try {
      await Promise.all([
        this.meterProvider?.forceFlush(),
        this.tracerProvider?.forceFlush(),
      ]);
      logInfo('[CustomerOtelClient] Force flush complete');
    } catch (error) {
      logException(error, '[CustomerOtelClient] Error during force flush');
    }
  }

  /**
   * Shutdown the telemetry client gracefully
   */
  public async shutdown(): Promise<void> {
    try {
      await Promise.all([
        this.meterProvider?.shutdown(),
        this.tracerProvider?.shutdown(),
      ]);
      this.meterProvider = null;
      this.tracerProvider = null;
      this.customerTraceSurface = 'none';
      this.genAiMetricLeg = false;
      logInfo('[CustomerOtelClient] Shutdown complete');
    } catch (error) {
      logException(error, '[CustomerOtelClient] Error during shutdown');
    }
  }
}
