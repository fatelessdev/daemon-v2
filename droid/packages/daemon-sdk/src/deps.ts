import { defaultDaemonHelpers } from './default-helpers';
import {
  AuthenticationError,
  MetaError,
  PermissionNotFoundError,
} from './errors';
import { retryWithLogger, type RetryOptions } from './retry';

import type { DroidObservability } from '@factory/droid-sdk-core/observability';
import type {
  MachineConnectionType,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { ToolStreamingUpdate } from '@factory/droid-sdk-core/protocol/droid';
import type { TokenUsage } from '@factory/droid-sdk-core/protocol/session';
import type {
  FactoryDroidMessage,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import type { Context } from '@opentelemetry/api';

export type LogMetadata = Record<string, unknown>;
export type MetricLabels = Record<
  string,
  string | number | boolean | undefined
>;
export type Attribute =
  | string
  | number
  | boolean
  | string[]
  | number[]
  | boolean[];
export type Attributes = Record<string, Attribute | undefined>;
export type TraceContext = Context;

interface MetricOptions {
  traceContext?: TraceContext;
}

export interface DaemonSpan {
  addEvent(name: string, attributes?: Attributes): void;
  setAttributes(attributes: Attributes): void;
}

export interface DaemonCoreDeps {
  logger: {
    error(message: string, metadata?: LogMetadata): void;
    exception(error: unknown, message: string, metadata?: LogMetadata): void;
    info(message: string, metadata?: LogMetadata): void;
    warn(message: string, metadata?: LogMetadata): void;
  };
  metrics: {
    addToCounter(
      metric: string,
      value: number,
      labels?: MetricLabels,
      options?: MetricOptions
    ): void;
    recordHistogram(
      metric: string,
      value: number,
      labels?: MetricLabels,
      options?: MetricOptions
    ): void;
  };
  tracing: {
    trace<T>(
      name: string,
      fn: (span: DaemonSpan, context: TraceContext) => T,
      options?: {
        attributes?: Attributes;
        parentContext?: TraceContext;
      }
    ): T;
    getCurrentContext(): TraceContext;
    injectContext<T extends Record<string, unknown>>(
      carrier: T,
      context: TraceContext
    ): T;
    extractContext(carrier?: Record<string, unknown>): TraceContext | undefined;
    setActiveSpanAttributes(attributes: Attributes): void;
  };
  helpers: typeof defaultDaemonHelpers;
}

const defaultSpan: DaemonSpan = {
  addEvent() {},
  setAttributes() {},
};
const defaultTraceContext: TraceContext = {
  getValue() {
    return undefined;
  },
  setValue() {
    return defaultTraceContext;
  },
  deleteValue() {
    return defaultTraceContext;
  },
};

export const defaultDaemonCoreDeps: DaemonCoreDeps = {
  logger: {
    error() {},
    exception() {},
    info() {},
    warn() {},
  },
  metrics: {
    addToCounter() {},
    recordHistogram() {},
  },
  tracing: {
    trace(_name, fn, options) {
      return fn(defaultSpan, options?.parentContext ?? defaultTraceContext);
    },
    getCurrentContext() {
      return defaultTraceContext;
    },
    injectContext(carrier) {
      return carrier;
    },
    extractContext() {
      return undefined;
    },
    setActiveSpanAttributes() {},
  },
  helpers: defaultDaemonHelpers,
};

let daemonCoreDeps = defaultDaemonCoreDeps;

export function configureDaemonCoreDeps(overrides: {
  logger?: Partial<DaemonCoreDeps['logger']>;
  metrics?: Partial<DaemonCoreDeps['metrics']>;
  tracing?: Partial<DaemonCoreDeps['tracing']>;
  helpers?: Partial<DaemonCoreDeps['helpers']>;
}): void {
  daemonCoreDeps = {
    logger: {
      ...daemonCoreDeps.logger,
      ...overrides.logger,
    },
    metrics: {
      ...daemonCoreDeps.metrics,
      ...overrides.metrics,
    },
    tracing: {
      ...daemonCoreDeps.tracing,
      ...overrides.tracing,
    },
    helpers: {
      ...daemonCoreDeps.helpers,
      ...overrides.helpers,
    },
  };
}

export function getPermissionToolInputForDisplay(
  ...args: Parameters<
    typeof defaultDaemonHelpers.getPermissionToolInputForDisplay
  >
): ReturnType<typeof defaultDaemonHelpers.getPermissionToolInputForDisplay> {
  return daemonCoreDeps.helpers.getPermissionToolInputForDisplay(...args);
}

export function buildUserMessageContentBlocks(
  ...args: Parameters<typeof defaultDaemonHelpers.buildUserMessageContentBlocks>
): ReturnType<typeof defaultDaemonHelpers.buildUserMessageContentBlocks> {
  return daemonCoreDeps.helpers.buildUserMessageContentBlocks(...args);
}

export function inspectJsonRpcEnvelope(
  ...args: Parameters<typeof defaultDaemonHelpers.inspectJsonRpcEnvelope>
): ReturnType<typeof defaultDaemonHelpers.inspectJsonRpcEnvelope> {
  return daemonCoreDeps.helpers.inspectJsonRpcEnvelope(...args);
}

export function hasDecoupledInteractionSettings(
  ...args: Parameters<
    typeof defaultDaemonHelpers.hasDecoupledInteractionSettings
  >
): ReturnType<typeof defaultDaemonHelpers.hasDecoupledInteractionSettings> {
  return daemonCoreDeps.helpers.hasDecoupledInteractionSettings(...args);
}

export function filterMessagesForUI(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return daemonCoreDeps.helpers.filterMessagesForUI(messages);
}

export function sumTokenUsage(
  values: Iterable<Partial<TokenUsage>>
): TokenUsage {
  return daemonCoreDeps.helpers.sumTokenUsage(values);
}

export function areToolStreamingUpdatesEqual(
  left: ToolStreamingUpdate,
  right: ToolStreamingUpdate
): boolean {
  return daemonCoreDeps.helpers.areToolStreamingUpdatesEqual(left, right);
}

export function getSubagentCallingMetadata(
  ...args: Parameters<typeof defaultDaemonHelpers.getSubagentCallingMetadata>
): ReturnType<typeof defaultDaemonHelpers.getSubagentCallingMetadata> {
  return daemonCoreDeps.helpers.getSubagentCallingMetadata(...args);
}

export function hasSubagentSessionTag(
  ...args: Parameters<typeof defaultDaemonHelpers.hasSubagentSessionTag>
): ReturnType<typeof defaultDaemonHelpers.hasSubagentSessionTag> {
  return daemonCoreDeps.helpers.hasSubagentSessionTag(...args);
}

export function summarizeSessionToolUsage(messages: FactoryDroidMessage[]): {
  toolUseCount: number;
  durationMs?: number;
} {
  return daemonCoreDeps.helpers.summarizeSessionToolUsage(messages);
}

export function machineTypeToMachineConnectionType(
  machineType: MachineType
): MachineConnectionType {
  return daemonCoreDeps.helpers.machineTypeToMachineConnectionType(machineType);
}

export function getToolResultBlocks(message: {
  content?: FactoryDroidMessage['content'] | string | null;
}): ToolResultBlock[] {
  return daemonCoreDeps.helpers.getToolResultBlocks(message);
}

export function getToolResultToolUseId(
  ...args: Parameters<typeof defaultDaemonHelpers.getToolResultToolUseId>
): ReturnType<typeof defaultDaemonHelpers.getToolResultToolUseId> {
  return daemonCoreDeps.helpers.getToolResultToolUseId(...args);
}

export function isPendingToolResultMarker(
  ...args: Parameters<typeof defaultDaemonHelpers.isPendingToolResultMarker>
): ReturnType<typeof defaultDaemonHelpers.isPendingToolResultMarker> {
  return daemonCoreDeps.helpers.isPendingToolResultMarker(...args);
}

export function isPersistedHookMessage(
  ...args: Parameters<typeof defaultDaemonHelpers.isPersistedHookMessage>
): ReturnType<typeof defaultDaemonHelpers.isPersistedHookMessage> {
  return daemonCoreDeps.helpers.isPersistedHookMessage(...args);
}

export function toError(error: unknown): Error {
  return daemonCoreDeps.helpers.toError(error);
}

export function retry<T extends (...args: Parameters<T>) => ReturnType<T>>(
  func: T,
  options?: RetryOptions<ReturnType<T>>
): (...args: Parameters<T>) => Promise<ReturnType<T>> {
  return retryWithLogger(func, options, (message, metadata) =>
    daemonCoreDeps.logger.warn(message, metadata)
  );
}

export function logError(
  message: string,
  metadata?: LogMetadata,
  _options?: unknown
): void {
  daemonCoreDeps.logger.error(message, metadata);
}

export function logException(
  error: unknown,
  message: string,
  metadata?: LogMetadata,
  _options?: unknown
): void {
  daemonCoreDeps.logger.exception(error, message, metadata);
}

export function logInfo(
  message: string,
  metadata?: LogMetadata,
  _options?: unknown
): void {
  daemonCoreDeps.logger.info(message, metadata);
}

export function logWarn(
  message: string,
  metadata?: LogMetadata,
  _options?: unknown
): void {
  daemonCoreDeps.logger.warn(message, metadata);
}

export class Metrics {
  static addToCounter(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: MetricOptions
  ): void {
    daemonCoreDeps.metrics.addToCounter(metric, value, labels, options);
  }

  static recordHistogram(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: MetricOptions
  ): void {
    daemonCoreDeps.metrics.recordHistogram(metric, value, labels, options);
  }
}

/** Adapt injected sinks to the existing best-effort observability boundary. */
export function getSecureChannelObservability(): DroidObservability {
  return {
    metrics: {
      record: (event) => {
        const labels: MetricLabels = {};
        for (const [key, value] of Object.entries(event.attributes ?? {})) {
          labels[key] = value ?? undefined;
        }
        daemonCoreDeps.metrics.addToCounter(event.name, event.value, labels);
      },
    },
    logger: {
      log: (event) =>
        daemonCoreDeps.logger.warn(event.message, event.attributes),
    },
  };
}

export class OtelTracing {
  static trace<T>(
    name: string,
    fn: (span: DaemonSpan, context: TraceContext) => T,
    options?: {
      attributes?: Attributes;
      parentContext?: TraceContext;
    }
  ): T {
    return daemonCoreDeps.tracing.trace(name, fn, options);
  }

  static getCurrentContext(): TraceContext {
    return daemonCoreDeps.tracing.getCurrentContext();
  }

  static injectContext<T extends Record<string, unknown>>(
    carrier: T,
    context: TraceContext
  ): T {
    return daemonCoreDeps.tracing.injectContext(carrier, context);
  }

  static extractContext(
    carrier?: Record<string, unknown>
  ): TraceContext | undefined {
    return daemonCoreDeps.tracing.extractContext(carrier);
  }

  static setActiveSpanAttributes(attributes: Attributes): void {
    daemonCoreDeps.tracing.setActiveSpanAttributes(attributes);
  }
}

export { MetaError, PermissionNotFoundError };

export function isAuthenticationError(error: unknown): error is Error {
  return (
    error instanceof AuthenticationError ||
    (error instanceof Error && error.name === 'AuthenticationError')
  );
}

// packages/logging/src/metrics/enums.ts owns the canonical metric registry.
// This dependency-constrained SDK mirrors its serialized subset; logging-side
// tests enforce parity without importing logging into the universal SDK.
export enum Metric {
  DAEMON_SECURE_CHANNEL_FAILURE_COUNT = 'daemon_secure_channel_failure_count',
  DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT = 'daemon_secure_channel_handshake_outcome_count',
  FACTORY_APP_COMPUTER_CONNECT_SLI_ATTEMPT_COUNT = 'factory_app_computer_connect_sli_attempt_count',
  FACTORY_APP_COMPUTER_CONNECT_SLI_DURATION_MS = 'factory_app_computer_connect_sli_duration_ms',
  /**
   * Time from a computer-connect episode's start until the daemon first
   * becomes connected + authenticated. Emitted once per episode that reaches
   * readiness, so the readiness/polling tail is measurable independently of
   * the episode's total connection lifetime.
   */
  FACTORY_APP_COMPUTER_CONNECT_SLI_TIME_TO_READY_MS = 'factory_app_computer_connect_sli_time_to_ready_ms',
  FACTORY_APP_JSONRPC_AUTHENTICATION_SUCCESS_COUNT = 'factory_app_jsonrpc_authentication_success_count',
  FACTORY_APP_JSONRPC_AUTHENTICATION_TOTAL_COUNT = 'factory_app_jsonrpc_authentication_total_count',
  FACTORY_APP_JSONRPC_NOTIFICATION_COUNT = 'factory_app_jsonrpc_notification_count',
  FACTORY_APP_JSONRPC_RESPONSE_VALIDATION_FAILURE_COUNT = 'factory_app_jsonrpc_response_validation_failure_count',
}

// Canonical span names and attributes live in packages/logging/src/tracing/enums.ts.
// SDK mirrors retain exactly the same serialized names without a logging dependency.
export enum SpanName {
  COMPUTER_CONNECT = 'computer.connect',
  COMPUTER_ENSURE_RUNNING = 'computer.ensure_running',
  WEBSOCKET_CONNECT = 'websocket.connect',
  WEB_DAEMON_AUTHENTICATE = 'web.daemon.authenticate',
  WEB_DAEMON_CONNECT_ATTEMPT = 'web.daemon.connect_attempt',
  WEB_RECEIVE_ASK_USER_REQUEST = 'web.receive_ask_user_request',
  WEB_RECEIVE_NOTIFICATION = 'web.receive_notification',
  WEB_RECEIVE_PERMISSION_REQUEST = 'web.receive_permission_request',
  WEB_RECEIVE_PICK_OPTIONS_REQUEST = 'web.receive_pick_options_request',
  WEB_RELAY_AUTH = 'web.relay_auth',
  WEB_RELAY_AUTH_HANDSHAKE = 'web.relay_auth.handshake',
  WEB_RELAY_AUTH_TOKEN_FETCH = 'web.relay_auth.token_fetch',
  WEB_SECURE_CHANNEL_HANDSHAKE = 'web.secure_channel.handshake',
  WEB_RPC_REQUEST = 'web.rpc_request',
}

export enum SpanAttribute {
  FACTORY_CLIENT_SURFACE = 'factory.client.surface',
  FACTORY_COMPUTER_CONNECT_ATTEMPT_ID = 'factory.computer.connect.attempt_id',
  FACTORY_COMPUTER_CONNECT_ATTEMPT_TRIGGER = 'factory.computer.connect.attempt_trigger',
  FACTORY_COMPUTER_CONNECT_FAILURE_REASON = 'factory.computer.connect.failure_reason',
  FACTORY_COMPUTER_CONNECT_OUTCOME = 'factory.computer.connect.outcome',
  FACTORY_COMPUTER_CONNECT_START_TYPE = 'factory.computer.connect.start_type',
  FACTORY_COMPUTER_ID = 'factory.computer.id',
  FACTORY_DAEMON_CONNECT_ATTEMPTS = 'factory.daemon.connect_attempts',
  FACTORY_DAEMON_CONNECT_ATTEMPT_INDEX = 'factory.daemon.connect_attempt_index',
  FACTORY_DAEMON_TRANSPORT = 'factory.daemon.transport',
  FACTORY_DAEMON_TRANSPORT_SECURE = 'factory.daemon.transport_secure',
  FACTORY_MACHINE_PROVIDER = 'factory.machine.provider',
  FACTORY_MACHINE_TYPE = 'factory.machine.type',
  FACTORY_RPC_TIMED_OUT = 'factory.rpc.timed_out',
  FACTORY_SECURE_CHANNEL_FAILURE = 'factory.secure_channel.failure',
  FACTORY_SECURE_CHANNEL_FAILURE_CODE = 'factory.secure_channel.failure_code',
  FACTORY_SECURE_CHANNEL_OUTCOME = 'factory.secure_channel.outcome',
  NOTIFICATION_TYPE = 'notification.type',
  RPC_METHOD = 'rpc.method',
  RPC_REQUEST_ID = 'rpc.request_id',
  SESSION_ID = 'session.id',
  WEBSOCKET_CLOSE_CODE = 'websocket.close_code',
  WEBSOCKET_CLOSE_REASON = 'websocket.close_reason',
  WEBSOCKET_CONNECTION_ID = 'websocket.connection_id',
  WEBSOCKET_URL = 'websocket.url',
}

export enum SpanEvent {
  CLOSED = 'closed',
  CONNECTED = 'connected',
  CONNECTING = 'connecting',
  ERROR = 'error',
  TIMEOUT = 'timeout',
}

export type ClientUiSurface =
  | 'backend'
  | 'cli_acp'
  | 'cli_exec'
  | 'cli_tui'
  | 'daemon'
  | 'desktop'
  | 'relay'
  | 'sdk'
  | 'web';
export const ClientUiSurface = {
  Backend: 'backend',
  CliAcp: 'cli_acp',
  CliExec: 'cli_exec',
  CliTui: 'cli_tui',
  Daemon: 'daemon',
  Desktop: 'desktop',
  Relay: 'relay',
  Sdk: 'sdk',
  Web: 'web',
} satisfies Record<string, ClientUiSurface>;

export type FactoryDaemonTransport =
  | 'in_process'
  | 'ipc'
  | 'ws_direct'
  | 'ws_localhost'
  | 'ws_relay';
export const FactoryDaemonTransport = {
  InProcess: 'in_process',
  Ipc: 'ipc',
  WsDirect: 'ws_direct',
  WsLocalhost: 'ws_localhost',
  WsRelay: 'ws_relay',
} satisfies Record<string, FactoryDaemonTransport>;
