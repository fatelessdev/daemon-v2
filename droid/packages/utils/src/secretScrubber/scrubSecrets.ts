import { findSecrets } from './matchSecrets';

import type { SecretScrubOptions, SecretScrubResult } from './types';

// Telemetry has a stricter policy than user-visible output. Keep these patterns
// separate from findSecrets: value echoes and home paths are not credentials.
// They must not become Git findings or disappear from tool results by default.
export function scrubTelemetryContent(text: string): string {
  return text
    .replace(/\. Received [\s\S]*$/, '. Received [redacted]')
    .replace(
      /(?:file:\/\/)?(?:\/(?:Users|home)\/|\/root\/|[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))[\s\S]*/gi,
      '[redacted path]'
    );
}

export function tryScrubSecrets(
  text: string | (() => string | undefined),
  options: SecretScrubOptions = {}
): SecretScrubResult {
  try {
    // Serialization and credential detection share this fallible boundary.
    const value = typeof text === 'function' ? text() : text;
    if (typeof value !== 'string') return { success: false };
    if (!value) return { success: true, value };
    const resultChars = value.split('');
    for (const { start, end } of findSecrets(value)) {
      for (let i = start; i < end; i++) {
        if (resultChars[i] !== '\n') resultChars[i] = '*';
      }
    }
    const masked = resultChars.join('');
    return {
      success: true,
      value: options.redactTelemetryContent
        ? scrubTelemetryContent(masked)
        : masked,
    };
    // eslint-disable-next-line factory/require-catch-handling -- cannot import @factory/logging here; it pulls in pino/node:async_hooks which breaks workflow bundles
  } catch {
    return { success: false };
  }
}

export function scrubSecrets(
  text: string,
  options: SecretScrubOptions = {}
): string {
  const result = tryScrubSecrets(text, options);
  if (result.success) return result.value;
  if (typeof text !== 'string') return '[unserializable]';
  return options.redactTelemetryContent ? scrubTelemetryContent(text) : text;
}

function scrubErrorMessage(
  error: unknown,
  message: string,
  options: SecretScrubOptions
): string {
  return options.redactTelemetryContent &&
    error instanceof SyntaxError &&
    message
    ? 'JSON parse failed (input omitted)'
    : scrubSecrets(message, options);
}

/** Scrub the actual error message separately so value echoes cannot fake frames. */
export function scrubErrorStack(
  error: unknown,
  options: SecretScrubOptions = {}
): string {
  if (
    error === null ||
    typeof error !== 'object' ||
    !('stack' in error) ||
    typeof error.stack !== 'string'
  ) {
    return '';
  }
  const stack = scrubSecrets(error.stack);
  if (
    'message' in error &&
    typeof error.message === 'string' &&
    error.message
  ) {
    const header =
      'name' in error && typeof error.name === 'string'
        ? `${error.name}: `
        : '';
    // Only the header owns this message. Splitting a matching frame path
    // could splice a scrubbed prefix back together with its private suffix.
    const messageStart = header.length;
    const messageEnd = messageStart + error.message.length;
    if (
      error.stack.startsWith(`${header}${error.message}`) &&
      (error.stack.length === messageEnd ||
        /^\r?\n[ \t]+at /.test(error.stack.slice(messageEnd)))
    ) {
      const frames = stack.slice(messageEnd);
      return `${scrubSecrets(stack.slice(0, messageStart), options)}${scrubErrorMessage(error, stack.slice(messageStart, messageEnd), options)}${scrubSecrets(frames, options)}`;
    }
  }
  if (
    options.redactTelemetryContent &&
    error instanceof SyntaxError &&
    error.message
  ) {
    return `${scrubSecrets(error.name, options)}: ${scrubErrorMessage(error, error.message, options)}`;
  }
  return scrubSecrets(stack, options);
}

function scrubValue(value: unknown, options: SecretScrubOptions): string {
  if (typeof value === 'string') return scrubSecrets(value, options);
  if (typeof value === 'number') return String(value);
  const result = tryScrubSecrets(
    () =>
      JSON.stringify(value, (_key, item: unknown) => {
        if (!(item instanceof Error)) return item;
        const header = scrubSecrets(`${item.name}: ${item.message}`);
        return {
          name: scrubSecrets(header.slice(0, item.name.length), options),
          message: scrubErrorMessage(
            item,
            header.slice(item.name.length + 2),
            options
          ),
          stack: item.stack && scrubErrorStack(item, options),
        };
      }),
    options
  );
  return result.success ? result.value : '[unserializable]';
}

export function scrubbed(
  value: unknown,
  options: SecretScrubOptions = {}
): string | undefined | string[] {
  if (value === undefined) return undefined;
  if (Array.isArray(value))
    return value.map((item) => scrubValue(item, options));
  return scrubValue(value, options);
}

/** Make a bounded, sanitized snapshot without modifying a caught Error. */
export function scrubError(
  error: Error,
  options: SecretScrubOptions = {}
): Error {
  function snapshot(current: Error, depth: number): Error {
    // A native Error snapshot, not an application failure; importing logging
    // here would introduce a cycle and break universal/workflow consumers.
    const header = scrubSecrets(`${current.name}: ${current.message}`);
    const result = new Error(
      scrubErrorMessage(current, header.slice(current.name.length + 2), options)
    );
    result.name = scrubSecrets(header.slice(0, current.name.length), options);
    result.stack = scrubErrorStack(current, options);
    if (depth < 3 && current.cause !== undefined) {
      result.cause =
        current.cause instanceof Error
          ? snapshot(current.cause, depth + 1)
          : scrubbed(current.cause, options);
    }
    return result;
  }
  return snapshot(error, 0);
}
