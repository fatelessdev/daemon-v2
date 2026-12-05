/**
 * CLI OpenTelemetry tracing client. Used for TUI, droid exec, droid
 * acp, and droid daemon modes. The global instance may be replaced
 * mid-process when the CLI dispatches into the daemon command.
 */

import {
  context,
  type Span,
  type Context,
  type Attributes,
  type Tracer,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  NodeTracerProvider,
  BatchSpanProcessor,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-node';

import { FactoryTelemetryConsent, ServiceName } from '@factory/common/shared';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { withConsentCheckedHeaders } from '@factory/logging/node';
import {
  SpanAttribute,
  SpanName,
  BaseOtelTracingClient,
  OTLP_TRACES_INGEST_PATH,
  getBatchSpanProcessorConfig,
  type StartSpanOptions,
} from '@factory/logging/tracing';
import { getFactoryTelemetryIngestBaseUrl } from '@factory/utils/environment';

import packageJson from '../../../package.json';
import { getAuthHeaders } from '@/api/config';
import { getEnv } from '@/environment';
import {
  ExitDestination,
  ExitEnvelopeKind,
} from '@/services/exitCourier/enums';
import { AGENT_TRACER_NAME } from '@/telemetry/agent/constants';
import {
  getFactoryTelemetryConsent,
  onFactoryTelemetryConsentChange,
} from '@/telemetry/consent';
import { ConsentGatedSpanExporter } from '@/telemetry/ConsentGatedSpanExporter';
import { createSpoolableTraceExporter } from '@/telemetry/spoolableOtlpExporters';
import { getAmbientMissionV2Identity } from '@/utils/cliTelemetryClient';
import { initializeCliOtelContextManager } from '@/utils/startupProcess';

/** Factory's trace ingest, which takes the Factory API headers. */
export function getFactoryTracesUrl(): string {
  return `${getFactoryTelemetryIngestBaseUrl()}${OTLP_TRACES_INGEST_PATH}`;
}

/**
 * Stamps the Missions 2.0 identity of the session that starts a span, as the
 * telemetry client tags its logs and metrics, so Factory traces join per
 * mission. Customer-exported spans come from another provider and are left
 * alone.
 */
const missionV2SpanProcessor: SpanProcessor = {
  onStart(span) {
    const identity = getAmbientMissionV2Identity();
    if (!identity) return;
    span.setAttribute(SpanAttribute.FACTORY_MISSION_V2_ID, identity.missionId);
    span.setAttribute(SpanAttribute.FACTORY_MISSION_V2_ROLE, identity.kind);
  },
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

interface CliOtelConfig {
  enabled: boolean;
  /** OTEL service.name override. Defaults to ServiceName.CLI; daemon command passes ServiceName.Daemon. */
  serviceName?: ServiceName;
  /** Extra resource attributes merged into every span (use the `factory.*` namespace). */
  extraResourceAttributes?: Attributes;
}

export class CliOtelTracingClient extends BaseOtelTracingClient {
  private provider: NodeTracerProvider | null = null;

  private tracer: Tracer | null = null;

  private unsubscribeConsent: (() => void) | null = null;

  constructor(config: CliOtelConfig) {
    super({
      enabled: config.enabled,
      serviceName: config.serviceName ?? ServiceName.CLI,
      serviceVersion: packageJson.version,
      deploymentEnv: getEnv().deploymentEnv ?? 'development',
      extraResourceAttributes: config.extraResourceAttributes,
    });

    if (this.enabled) {
      this.initializeProvider();
      // A denial is final for the process. A span started after it is dropped
      // at export, yet its id would still leave as the parent of requests.
      // The tracker replays nothing, so the answer is also read once here.
      const followConsent = (consent: FactoryTelemetryConsent) => {
        if (consent === FactoryTelemetryConsent.Denied) this.enabled = false;
      };
      this.unsubscribeConsent = onFactoryTelemetryConsentChange(followConsent);
      followConsent(getFactoryTelemetryConsent());
    }
  }

  /**
   * Initialize OTEL provider for CLI
   */
  private initializeProvider(): void {
    initializeCliOtelContextManager();
    // Configure OTLP exporter to send traces to the telemetryIngest cloud function.
    const exporter = createSpoolableTraceExporter(
      {
        url: getFactoryTracesUrl(),
        timeoutMillis: 10000,
        headers: withConsentCheckedHeaders(
          () => getAuthHeaders(),
          getFactoryTelemetryConsent
        ),
      },
      {
        kind: ExitEnvelopeKind.Http,
        destination: ExitDestination.FactoryTraces,
      }
    );

    // Create Node Tracer Provider
    this.provider = new NodeTracerProvider({
      resource: resourceFromAttributes(this.getResourceAttributes()),
      spanProcessors: [
        missionV2SpanProcessor,
        new BatchSpanProcessor(
          new ConsentGatedSpanExporter(exporter),
          getBatchSpanProcessorConfig()
        ),
      ],
    });

    // The CLI installs its process-wide async context manager at entrypoint
    // time so startup operation context propagates before this provider exists.
    this.provider.register({ contextManager: null });

    // Use provider's tracer directly to ensure spans go through our processors
    this.tracer = this.provider.getTracer(
      this.serviceName,
      this.serviceVersion
    );

    logInfo('[CliOtelTracingClient] CLI telemetry initialized', {
      name: this.serviceName,
    });
  }

  /**
   * Start a new span
   * @param name Span name (e.g., 'session.create', 'tool.execute')
   * @param parentContext Optional parent context for distributed tracing
   * @param attributes Span attributes
   * @returns Span instance, or undefined if OTEL not initialized
   */
  public startSpan(
    name: SpanName,
    parentContext?: Context,
    attributes: Attributes = {},
    options: StartSpanOptions = {}
  ): Span | undefined {
    if (!this.enabled) {
      return undefined;
    }

    if (!this.tracer) {
      throw new MetaError('Tracer not initialized');
    }

    const ctx = parentContext || context.active();
    return this.tracer.startSpan(
      name,
      {
        attributes,
        ...(options?.startTime !== undefined
          ? { startTime: options.startTime }
          : {}),
        ...(options?.links !== undefined ? { links: options.links } : {}),
      },
      ctx
    );
  }

  /** Dedicated scope for content-free agent-loop traces sent to Factory. */
  public getAgentTracer(): Tracer | null {
    if (!this.enabled || !this.provider) return null;
    return this.provider.getTracer(AGENT_TRACER_NAME, this.serviceVersion);
  }

  /**
   * Flush buffered spans to the OTLP exporter without shutting down.
   * Used by the post-agent_ready flush and the shutdown coordinator.
   */
  public async forceFlush(): Promise<void> {
    if (this.provider) {
      await this.provider.forceFlush();
    }
  }

  /**
   * Shutdown the tracer provider gracefully
   */
  public async shutdown(): Promise<void> {
    this.unsubscribeConsent?.();
    if (this.provider) {
      await this.provider.shutdown();
    }
  }
}
