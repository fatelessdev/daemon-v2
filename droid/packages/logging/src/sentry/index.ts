/**
 * Shared utilities for Sentry integration
 * and utilities for checking if Sentry is enabled.
 */

import { isSentryEnabledFromConfig } from '../loggerConfig';
import { SentryAdapter } from './types';

let sentryAdapter: SentryAdapter | null = null;

/**
 * Checks if Sentry is enabled. Reads directly from the seeded logger config.
 * Callers should ensure `setLoggerConfig(...)` was called at the composition
 * root; otherwise the process.env fallback is used.
 */
export function isSentryEnabled(): boolean {
  // When no adapter is registered, Sentry is effectively disabled even if
  // config says otherwise — preserves prior behavior.
  if (!sentryAdapter) return false;
  return isSentryEnabledFromConfig();
}

export function setSentryAdapter(adapter: SentryAdapter): void {
  sentryAdapter = adapter;
}

export function getSentryAdapter(): SentryAdapter | undefined {
  if (!sentryAdapter) {
    return undefined;
  }
  return sentryAdapter;
}

/**
 * Wraps a Sentry SDK transport factory so an envelope is sent only while
 * `isAllowed()` holds; others are dropped with an empty (accepted) response,
 * so the SDK neither retries nor queues them. Pass the SDK's own factory,
 * such as `makeFetchTransport` or `makeElectronTransport`. Typed
 * structurally so this package needs no Sentry dependency.
 */
export function withConsentGatedSentryTransport<
  Options,
  Envelope,
  Response extends object,
>(
  makeTransport: (options: Options) => {
    send(envelope: Envelope): PromiseLike<Response>;
    flush(timeout?: number): PromiseLike<boolean>;
  },
  isAllowed: () => boolean
): (options: Options) => {
  send(envelope: Envelope): PromiseLike<Partial<Response>>;
  flush(timeout?: number): PromiseLike<boolean>;
} {
  return (options) => {
    const transport = makeTransport(options);
    return {
      send: async (envelope) =>
        isAllowed() ? await transport.send(envelope) : {},
      flush: async (timeout) => await transport.flush(timeout),
    };
  };
}
