import { trace } from '@opentelemetry/api';
import has from 'lodash/has';

import {
  ClientType,
  type ClientRequestAttribution,
} from '@factory/droid-sdk-core/protocol/shared';

import { ExecutionEnvironment } from './enums';
import { LogMetadata } from './metadata/types';
import { getRequestStore, runRequestStore } from './requestLocal';
import { getSentryAdapter, isSentryEnabled } from './sentry';

import type { RequestLocalContext } from './types';
import type { Context } from '@opentelemetry/api';

type RequestAttributionLogContext = Pick<
  RequestLocalContext,
  | 'clientType'
  | 'sdkLanguage'
  | 'sdkVersion'
  | 'requestSurface'
  | 'execOutputFormat'
  | 'execInputFormat'
>;

export function getOtelCorrelationTags(
  context?: Context
): Record<string, string> {
  const spanContext = (
    context ? trace.getSpan(context) : trace.getActiveSpan()
  )?.spanContext();

  return {
    ...(spanContext?.traceId ? { traceId: spanContext.traceId } : {}),
    ...(spanContext?.spanId ? { spanId: spanContext.spanId } : {}),
  };
}

export function getTelemetryCorrelationTags(
  context?: Context
): Record<string, string> {
  const sentrySpanContext = isSentryEnabled()
    ? getSentryAdapter()?.getActiveSpan()?.spanContext()
    : undefined;

  return {
    ...getOtelCorrelationTags(context),
    ...(sentrySpanContext?.traceId
      ? { sentryTraceId: sentrySpanContext.traceId }
      : {}),
    ...(sentrySpanContext?.spanId
      ? { sentrySpanId: sentrySpanContext.spanId }
      : {}),
  };
}

export function getRequestAttributionLogContext(
  attribution: ClientRequestAttribution | undefined
): RequestAttributionLogContext {
  return {
    clientType: attribution?.client,
    // Explicit undefined clears metadata left by a previous worker request.
    requestSurface: attribution?.requestSurface,
    execOutputFormat: attribution?.execOutputFormat,
    execInputFormat: attribution?.execInputFormat,
    sdkLanguage:
      attribution?.client === ClientType.SDK
        ? attribution.sdk.language
        : undefined,
    sdkVersion:
      attribution?.client === ClientType.SDK
        ? attribution.sdk.version
        : undefined,
  };
}

/**
 * Runs `fn` as one unit of work attributed to `attribution`, where
 * `undefined` is unknown. Every caller-derived field of the enclosing scope
 * is replaced and the rest (org, session, tracing) kept. The only way a
 * caller enters a request scope.
 */
export function runWithAttribution<T>(
  attribution: ClientRequestAttribution | undefined,
  fn: () => T
): T {
  const {
    clientType: _clientType,
    sdkLanguage: _sdkLanguage,
    sdkVersion: _sdkVersion,
    requestSurface: _requestSurface,
    execOutputFormat: _execOutputFormat,
    execInputFormat: _execInputFormat,
    turnId: _turnId,
    turnTrigger: _turnTrigger,
    rootTurnId: _rootTurnId,
    routerId: _routerId,
    requestAttribution: _requestAttribution,
    ...ambient
  } = getRequestStore() ?? {};
  return runRequestStore(
    {
      ...ambient,
      ...getRequestAttributionLogContext(attribution),
      requestAttribution: attribution,
    },
    fn
  );
}

export function getCause(error: unknown): unknown | undefined {
  if (error instanceof Error) {
    return error.cause;
  }
  return undefined;
}

export function getNameAndMessage(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  if (
    has(error, 'name') &&
    has(error, 'message') &&
    typeof error.name === 'string' &&
    typeof error.message === 'string'
  ) {
    return `${error.name}: ${error.message}`;
  }

  if (has(error, 'name') && typeof error.name === 'string') {
    return error.name;
  }

  return '';
}

/**
 * `permission=12 ask_user=3`: a histogram folded into one string field, since
 * LogMetadata takes no per-call maps. Undefined when there is nothing to
 * report, so the field is omitted rather than logged empty.
 */
export function describeHistogram(
  entries: Iterable<readonly [string, number]>
): string | undefined {
  const parts = Array.from(entries, ([key, count]) => `${key}=${count}`);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function extractKeyFromPath(path: string, key: string): string | null {
  const pathSegments = path.split('/').filter(Boolean);
  const keyIndex = pathSegments.indexOf(key);
  return keyIndex === -1 ? null : (pathSegments[keyIndex + 1] ?? null);
}

export function extractOrgIdFromPath(path: string): string | null {
  return extractKeyFromPath(path, 'organizations');
}

export function extractSessionIdFromPath(path: string): string | null {
  return extractKeyFromPath(path, 'sessions');
}

/**
 * Returns the current execution environment (client or server) based on the presence of a real
 * browser DOM (`window.document`) or a Node.js runtime.
 */
export function getExecutionEnvironment(
  nextRuntime?: string
): ExecutionEnvironment {
  // A `window` global alone does not imply a browser: dev tooling can polyfill
  // it onto a Node/Bun process. Ink's react-devtools integration does exactly
  // that (`global.window ||= global` when DEV=true), which silently rerouted
  // all CLI product metrics to the browser TelemetryClient in source-mode dev
  // runs. Require a DOM `document` so only real browser contexts classify as
  // CLIENT.
  if (typeof window !== 'undefined' && typeof window.document !== 'undefined') {
    return ExecutionEnvironment.CLIENT;
  }

  // Check for specific Node.js/server environment variables
  if (
    typeof process !== 'undefined' &&
    process.versions &&
    process.versions.node
  ) {
    return ExecutionEnvironment.SERVER;
  }

  // Optional signal for Next.js server components.
  // Callers can pass this when they already have runtime config available.
  // The default branch remains fully environment-agnostic.
  if (nextRuntime === 'nodejs') {
    return ExecutionEnvironment.SERVER;
  }

  // Default to client if environment is ambiguous
  return ExecutionEnvironment.CLIENT;
}

export function toSentryError(
  error: Pick<Error, 'name' | 'stack'>,
  message: string,
  cause?: unknown
): Error {
  const sentryErrorOptions = cause === undefined ? undefined : { cause };
  const sentryError = new Error(message, sentryErrorOptions);
  // Sentry uses the Error name as the title of the issue and the message as the subtitle
  // https://github.com/getsentry/sentry-react-native/issues/1033#issuecomment-2143619805.
  sentryError.name = error.name;
  sentryError.stack = error.stack;
  if (cause) sentryError.cause = cause;
  return sentryError;
}

export function normalizedMetadata(
  metadata: Record<string, unknown> | LogMetadata | undefined
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  return Object.fromEntries(
    Object.entries(metadata)
      .filter(([_key, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        value instanceof Error
          ? {
              name: value.name,
              message: value.message,
              stack: value.stack,
            }
          : value,
      ])
  );
}
