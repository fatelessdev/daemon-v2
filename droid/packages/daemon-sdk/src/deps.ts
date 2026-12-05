import { defaultDaemonHelpers } from './default-helpers';
import { AuthenticationError } from './errors';
import { retryWithLogger } from './retry';

import type {
  Attributes,
  DaemonCoreDeps,
  DaemonSpan,
  LogMetadata,
  MetricLabels,
  RetryOptions,
  TraceContext,
} from './types';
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

const defaultDaemonCoreDeps: DaemonCoreDeps = {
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
export { defaultDaemonCoreDeps };

let daemonCoreDeps = defaultDaemonCoreDeps;

export function getDaemonCoreDeps(): DaemonCoreDeps {
  return daemonCoreDeps;
}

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

/**
 * The messages a user sees, in order. Results are not copies: a message with
 * nothing to hide is returned as the same object, and a stripped message as a
 * projection that later calls return again. Treat them as read-only; mutating
 * one changes the input or what later calls return.
 */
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

/** Adapt injected sinks to the existing best-effort observability boundary. */
export function getSecureChannelObservability(): DroidObservability {
  return {
    metrics: {
      record: (event) => {
        const labels: MetricLabels = {};
        for (const [key, value] of Object.entries(event.attributes ?? {})) {
          labels[key] = value ?? undefined;
        }
        if (event.kind === 'histogram') {
          daemonCoreDeps.metrics.recordHistogram(
            event.name,
            event.value,
            labels
          );
        } else {
          daemonCoreDeps.metrics.addToCounter(event.name, event.value, labels);
        }
      },
    },
    logger: {
      log: (event) => {
        switch (event.level) {
          case 'error':
            daemonCoreDeps.logger.error(event.message, event.attributes);
            break;
          case 'warn':
            daemonCoreDeps.logger.warn(event.message, event.attributes);
            break;
          case 'info':
          case 'debug':
            daemonCoreDeps.logger.info(event.message, event.attributes);
            break;
          default: {
            const exhaustive: never = event.level;
            return exhaustive;
          }
        }
      },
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

export function isAuthenticationError(error: unknown): error is Error {
  return (
    error instanceof AuthenticationError ||
    (error instanceof Error && error.name === 'AuthenticationError')
  );
}
