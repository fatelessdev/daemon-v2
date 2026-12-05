import { DaemonClientMetaError } from '@factory/daemon-sdk';
import {
  scrubbed,
  scrubError,
  scrubErrorStack,
  scrubSecrets,
  scrubTelemetryContent,
} from '@factory/utils/secretScrubber';

import { TELEMETRY_SCRUB_OPTIONS } from './constants';
import { LogLevel } from './enums';
import {
  isFactoryBackendWarningError,
  isFetchError,
  MetaError,
  ResponseError,
} from './errors/index';
import { getLogToConsole } from './getLogToConsole';
import { ErrorMetadata, LogMetadata, LogOptions } from './metadata/types';
import {
  isCmekOrgRequest,
  isEnterpriseOrgRequest,
  isEuResidencyRequest,
} from './regionResolver';
import { getSentryAdapter, isSentryEnabled } from './sentry';
import { getCause, toSentryError, getNameAndMessage } from './utils';

// Sanitize tag value: max 200 chars, no newlines
// String() throws for an object without a callable toString or valueOf (a
// null-prototype record, or `{ toString: null }`), and a throw here would end
// logException before it writes anything.
const tagText = (val: unknown): string => {
  if (val === null || (typeof val !== 'object' && typeof val !== 'function')) {
    return String(val);
  }
  const toText: unknown = Reflect.get(val, 'toString');
  return typeof toText === 'function'
    ? String(val)
    : Object.prototype.toString.call(val);
};

const sanitizeTagValue = (val: unknown): string => {
  const strValue = tagText(val).replace(/\n/g, ' ');
  return strValue.length > 200 ? `${strValue.substring(0, 197)}...` : strValue;
};

/**
 * Helper function to execute a callback with Sentry scope containing metadata
 * @param metadata Optional metadata to attach as tags
 * @param callback Function to execute within the scope
 */
const withSentryScope = (metadata: LogMetadata, callback: () => void) => {
  if (metadata && Object.keys(metadata).length > 0 && isSentryEnabled()) {
    const adapter = getSentryAdapter();
    adapter?.withScope((scope) => {
      // Add metadata as tags
      Object.entries(metadata).forEach(([key, value]) => {
        const cleanValue = sanitizeTagValue(value);
        if (cleanValue) scope.setTag(key, cleanValue);
      });
      callback();
    });
  } else {
    callback();
  }
};

// Keys whose values are user-generated content. Secret scrubbing won't
// catch arbitrary user prose, so for EU-residency, enterprise, and CMEK orgs
// we drop the value entirely; other orgs keep these for analytics.
const CONTENT_KEYS_TO_FULLY_REDACT: ReadonlySet<string> = new Set([
  'textPreview',
  'summary',
  'command',
  'commands',
  'extractedCommands',
  'result',
  'query',
  'stderr',
  'stdout',
  'stderrTail',
  'line',
  'content',
  'contentSoFar',
  'prompt',
  'input',
  'output',
  'bodyPreview',
  'toolCallArgs',
  'payload',
  'args',
]);

export function redactMetadata(metadata: LogMetadata = {}): LogMetadata {
  const keysToScrub = new Set([
    'body',
    'error',
    'errorMessage',
    'messages',
    // Ensure HTTP headers are scrubbed as well (FAC-11165)
    'headers',
    // Ensure cause is scrubbed to prevent leaking API payloads (FAC-11621)
    'cause',
    // SSE payloads can contain LLM response content
    'payload',
    // Third-party error bodies can quote the credential they rejected
    'bodyPreview',
    // Process output can quote a credential: git echoes remote URLs, and a
    // failing filter or hook prints what it was handed
    'stderr',
    'stderrTail',
    'stdout',
  ]);

  // Keys that must be FULLY dropped (not merely secret-scrubbed) because their
  // values are user-generated content echoed back from the runtime — secret
  // scrubbing only removes known credential patterns, which is not enough to
  // protect CMEK expectations. Zod issue JSON built from a corrupted mission
  // artifact can contain arbitrary user text (descriptions, pasted snippets,
  // filenames), so we replace the value with a constant placeholder. See
  // #974 and `packages/logging/src/metadata/types.ts`.
  const keysToFullyRedact = new Set([
    // Legacy/dynamic callers may still send this former LogMetadata key.
    'factoryUserEmail',
    'issuesJson',
  ]);
  if (
    isEuResidencyRequest() ||
    isEnterpriseOrgRequest() ||
    isCmekOrgRequest()
  ) {
    for (const key of CONTENT_KEYS_TO_FULLY_REDACT) {
      keysToFullyRedact.add(key);
    }
  }
  const FULL_REDACTION_PLACEHOLDER = '[redacted]';

  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Object.fromEntries returns Record<string, V>; TS cannot recover the original mapped type
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => {
      if (value === undefined) return [key, value];

      if (keysToFullyRedact.has(key)) {
        return [key, FULL_REDACTION_PLACEHOLDER];
      }

      if (value instanceof Error)
        return [key, scrubError(value, TELEMETRY_SCRUB_OPTIONS)];

      if (!keysToScrub.has(key)) {
        if (typeof value === 'string')
          return [key, scrubTelemetryContent(value)];
        if (Array.isArray(value)) {
          return [
            key,
            value.map((item) =>
              typeof item === 'string' ? scrubTelemetryContent(item) : item
            ),
          ];
        }
        return [key, value];
      }

      return [key, scrubbed(value, TELEMETRY_SCRUB_OPTIONS)];
    })
  ) as LogMetadata;
}

interface LogExceptionOptions extends LogOptions {
  ignore400s?: boolean; // Whether to ignore 400 errors
}

/**
 * Walks an error `cause` chain (depth-limited) starting at `error` (inclusive),
 * appending a `\nCaused by:\n<stack>` segment for each node and merging each
 * `MetaError`/`ResponseError`'s `.metadata` into one object. Shared by
 * `logException` and `logWarn` so a `ResponseError`'s metadata (e.g. an upstream
 * API's response body) surfaces in logs instead of being dropped by shallow
 * `{ cause }` serialization. Closer (outer) metadata wins over deeper causes.
 */
function collectErrorChain(
  error: unknown,
  baseMetadata: LogMetadata
): { causedByStack: string; metadata: LogMetadata; deepestCause: unknown } {
  const causeMetadatas: LogMetadata[] = [];
  let causedByStack = '';
  let cause: unknown = error;
  let deepestCause: unknown = error;
  let depth = 0;
  while (cause && depth < 3) {
    causedByStack += `\nCaused by:\n${scrubErrorStack(cause, TELEMETRY_SCRUB_OPTIONS)}`;
    if (
      (cause instanceof MetaError ||
        cause instanceof ResponseError ||
        cause instanceof DaemonClientMetaError) &&
      cause.metadata
    ) {
      causeMetadatas.push(cause.metadata);
    }
    deepestCause = cause;
    cause = getCause(cause);
    depth++;
  }

  // Merge once, deepest cause first, so closer (outer) metadata wins and
  // `baseMetadata` wins overall; the error objects' own metadata is never
  // mutated.
  const metadata =
    causeMetadatas.length > 0
      ? Object.assign({}, ...causeMetadatas.reverse(), baseMetadata)
      : baseMetadata;

  return { causedByStack, metadata, deepestCause };
}

/**
 * Use instead of console.error to log error messages to Sentry.
 * @param message The error message
 * @param metadata Optional metadata to attach as tags
 * @param options Optional options including telemetry settings
 */
export function logError(
  message: string,
  metadata?: LogMetadata,
  options?: LogOptions
) {
  const scrubbedMessage = scrubSecrets(message, TELEMETRY_SCRUB_OPTIONS);
  const scrubbedMetadata = redactMetadata(metadata);
  const logToConsole = getLogToConsole();
  logToConsole(
    LogLevel.ERROR,
    scrubbedMessage,
    scrubbedMetadata,
    options || {}
  );

  if (isSentryEnabled()) {
    withSentryScope(scrubbedMetadata, () => {
      const adapter = getSentryAdapter();
      adapter?.captureMessage(scrubbedMessage);
    });
  }
}

const shouldLogToSentry = (
  error: unknown,
  { ignore400s = false }: LogExceptionOptions
): boolean => {
  if (!(error instanceof Error)) return false;

  if (ignore400s) {
    let e: Error | null = error;
    let depth = 0;
    while (e && depth < 3) {
      // Check FetchError (has response.status)
      if (isFetchError(e)) {
        if (e.response && e.response.status < 500) return false;
        break;
      }
      // Check ResponseError (has statusCode property)
      if (e instanceof ResponseError) {
        if (e.statusCode < 500) return false;
        break;
      }
      // Check if the error has a cause and continue checking it
      const cause = getCause(e);
      e = cause instanceof Error ? cause : null;
      depth++;
    }
  }
  return true;
};

/**
 * Use instead of console.error inside a catch block to log errors to Sentry.
 * @param error The error object
 * @param message Additional message to log with the error. Avoid using dynamic messages to ensure uniqueness.
 * @param metadata Optional metadata to attach as tags
 * @param options Optional options including telemetry and error handling settings
 */
export function logException(
  error: unknown,
  message: string,
  metadata?: ErrorMetadata,
  options?: LogExceptionOptions
) {
  const scrubbedMessage = scrubSecrets(message, TELEMETRY_SCRUB_OPTIONS);

  // The head error's stack is printed inline (no "Caused by:" prefix) and its
  // metadata seeds the merge; the chain walk handles only its causes.
  let combinedMetadata: LogMetadata = metadata || {};
  if (
    (error instanceof MetaError ||
      error instanceof ResponseError ||
      error instanceof DaemonClientMetaError) &&
    error.metadata
  ) {
    combinedMetadata = { ...error.metadata, ...combinedMetadata };
  }

  const firstCause = getCause(error) || metadata?.cause;
  const {
    causedByStack,
    metadata: enriched,
    deepestCause,
  } = collectErrorChain(firstCause, combinedMetadata);
  combinedMetadata = enriched;

  const safeError =
    error instanceof Error ? scrubError(error, TELEMETRY_SCRUB_OPTIONS) : error;
  const safeErrorName = scrubSecrets(
    getNameAndMessage(safeError),
    TELEMETRY_SCRUB_OPTIONS
  );
  const safeErrorStack = scrubErrorStack(safeError, TELEMETRY_SCRUB_OPTIONS);
  const consoleMessage = `${scrubbedMessage}\n${safeErrorStack}${causedByStack}`;

  if (firstCause) {
    combinedMetadata.cause = firstCause;
  }
  // Sentry's synthetic error attaches the deepest cause in the chain, matching
  // the prior behavior before this was factored into `collectErrorChain`.
  const cause = deepestCause ?? firstCause;

  const scrubbedMetadata = redactMetadata(combinedMetadata);
  const level = isFactoryBackendWarningError(error)
    ? LogLevel.WARN
    : LogLevel.ERROR;

  if (
    level === LogLevel.ERROR &&
    isSentryEnabled() &&
    shouldLogToSentry(error, options ?? {})
  ) {
    const safeCause =
      cause instanceof Error
        ? scrubError(cause, TELEMETRY_SCRUB_OPTIONS)
        : scrubbed(cause, TELEMETRY_SCRUB_OPTIONS);
    const sentryError = toSentryError(
      { name: safeErrorName, stack: safeErrorStack },
      scrubbedMessage,
      safeCause
    );

    withSentryScope(scrubbedMetadata, () => {
      const adapter = getSentryAdapter();
      adapter?.captureException(sentryError);
    });
  }

  const logToConsole = getLogToConsole();
  const scrubbedMetadataWithError = {
    ...scrubbedMetadata,
    error: safeErrorName,
  };

  if (level === LogLevel.WARN && isSentryEnabled()) {
    withSentryScope(scrubbedMetadataWithError, () => {
      const adapter = getSentryAdapter();
      adapter?.addBreadcrumb({
        type: 'warn',
        level: 'warning',
        category: 'warn',
        message: scrubbedMessage,
        data: scrubbedMetadataWithError,
      });
    });
  }

  logToConsole(level, consoleMessage, scrubbedMetadataWithError, options || {});
}

export function logInfo(
  message: string,
  metadata?: LogMetadata,
  options?: LogOptions
) {
  const scrubbedMessage = scrubSecrets(message, TELEMETRY_SCRUB_OPTIONS);
  const scrubbedMetadata = redactMetadata(metadata);
  const logToConsole = getLogToConsole();
  logToConsole(LogLevel.INFO, scrubbedMessage, scrubbedMetadata, options || {});
  if (isSentryEnabled()) {
    const adapter = getSentryAdapter();
    adapter?.addBreadcrumb({
      type: 'debug',
      message: scrubbedMessage,
      data: scrubbedMetadata,
    });
  }
}

export function logWarn(
  message: string,
  metadata?: LogMetadata,
  options?: LogOptions
) {
  const scrubbedMessage = scrubSecrets(message, TELEMETRY_SCRUB_OPTIONS);

  // When a `cause` error is passed, surface its full stack chain and merge any
  // `MetaError`/`ResponseError` metadata (e.g. an upstream API response body)
  // into the console log — the same enrichment `logException` does. Plain
  // `{ cause }` serialization only keeps name/message/stack and drops `.metadata`.
  let combinedMetadata: LogMetadata = metadata || {};
  let consoleMessage = scrubbedMessage;
  const cause = metadata?.cause;
  const hasErrorCause = cause instanceof Error;
  if (hasErrorCause) {
    const { causedByStack, metadata: enriched } = collectErrorChain(
      cause,
      combinedMetadata
    );
    combinedMetadata = enriched;
    // `causedByStack` already includes the cause's own "Caused by:" stack plus
    // any nested chain, so the full trace is visible in the console message.
    consoleMessage = `${scrubbedMessage}${causedByStack}`;
  }

  const scrubbedMetadata = redactMetadata(combinedMetadata);
  const logToConsole = getLogToConsole();
  logToConsole(LogLevel.WARN, consoleMessage, scrubbedMetadata, options || {});

  // Skip the Sentry breadcrumb on the cause-enrichment path: it can carry
  // hoisted upstream response detail (e.g. `bodyPreview`) and a large stack
  // chain that shouldn't be pushed to Sentry. Plain warnings keep their
  // breadcrumb, but `bodyPreview` is stripped from the breadcrumb data
  // because provider diagnostics can include request-derived text that
  // should not reach Sentry even after secret scrubbing.
  if (!hasErrorCause && isSentryEnabled()) {
    const adapter = getSentryAdapter();
    const { bodyPreview: _stripped, ...breadcrumbData } = scrubbedMetadata;
    adapter?.addBreadcrumb({
      type: 'warn',
      level: 'warning',
      category: 'warn',
      message: scrubbedMessage,
      data: breadcrumbData,
    });
  }
}

// A symbol keeps unscoped warnings apart from every string scope key, including ''.
const UNSCOPED_WARN_ONCE_KEYS = Symbol('unscoped');
const warnOnceKeys = new Map<
  string | typeof UNSCOPED_WARN_ONCE_KEYS,
  Set<string>
>();

/**
 * Like logWarn, but only emits the warning once per unique key per process.
 * An optional static scope bounds its keys without affecting other warnings.
 */
export function logWarnOnce(
  key: string,
  message: string,
  metadata?: LogMetadata,
  options?: LogOptions & { scope?: { key: string; maxKeys: number } }
) {
  const { scope, ...logOptions } = options ?? {};
  const registryKey = scope ? scope.key : UNSCOPED_WARN_ONCE_KEYS;
  const keys = warnOnceKeys.get(registryKey) ?? new Set<string>();
  if (keys.has(key) || keys.size >= (scope?.maxKeys ?? Infinity)) return;
  keys.add(key);
  warnOnceKeys.set(registryKey, keys);
  logWarn(message, metadata, logOptions);
}
