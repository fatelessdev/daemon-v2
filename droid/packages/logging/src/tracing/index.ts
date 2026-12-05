export { BaseOtelTracingClient } from './BaseOtelTracingClient';
export { getStartupTraceRecorder } from './startup';
export {
  FACTORY_REGION_RESOURCE_ATTRIBUTE,
  OTLP_TRACES_INGEST_PATH,
  VERCEL_ENV_RESOURCE_ATTRIBUTE,
} from './constants';
export { getBatchSpanProcessorConfig, isTraceSampled } from './config';
export { OtelTracing } from './OtelTracing';
export { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
export {
  ClientUiSurface,
  ComputerListPhase,
  ComputerReadPhase,
  DaemonLoadSessionWorker,
  DaemonRpcPhase,
  LlmProxyPhase,
  ProvisioningOperation,
  RouteContextPhase,
  SessionKind,
  SessionLoadPhase,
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
  type Link,
  type Span,
} from '@opentelemetry/api';
