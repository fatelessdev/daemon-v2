export { BaseOtelTracingClient } from './BaseOtelTracingClient';
export { getStartupTraceRecorder } from './startup';
export { OTLP_TRACES_INGEST_PATH } from './constants';
export { getBatchSpanProcessorConfig } from './config';
export { OtelTracing } from './OtelTracing';
export { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
export {
  ClientUiSurface,
  LlmProxyPhase,
  ProvisioningOperation,
  SessionKind,
  SpanAttribute,
  SpanEvent,
  SpanName,
} from './enums';
export {
  deriveSessionAttributionFromPlatform,
  getFactoryCreateSessionSpanAttributes,
  getFactorySessionAttributionAttributes,
  isMeaningfulSessionSource,
} from './sessionAttributes';
export type {
  BeginStartupOperationOptions,
  DerivedSessionAttribution,
  DrainStartupTraceOptions,
  EndStartupOperationOptions,
  FactoryCreateSessionSpanParams,
  FactorySessionAttributionParams,
  FactorySessionOrigin,
  LlmProxyPhaseOptions,
  SessionAttributionPlatform,
  StartSpanOptions,
  TraceOptions,
  StartupClockAnchor,
  StartupObservationListener,
  StartupOperationRecord,
  StartupOperationScope,
  StartupRootEvent,
} from './types';
export {
  SpanStatusCode,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';
