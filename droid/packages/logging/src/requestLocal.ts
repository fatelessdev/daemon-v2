import { MetaError } from './errors';

import type { RequestLocalContext } from './types';

type RequestLocalStorage = {
  run<T>(store: RequestLocalContext, cb: () => T): T;
  getStore(): RequestLocalContext | undefined;
};

// Shared through globalThis because Next.js bundles instrumentation and each
// route separately, each with its own copy of this module: a span processor
// registered in instrumentation must see the store a route handler set.
const GLOBAL_KEY = Symbol.for('factory.requestLocalStorage');

let requestLocalStorage: RequestLocalStorage | undefined;
const isElectronRenderer =
  typeof window !== 'undefined' &&
  typeof process !== 'undefined' &&
  process.versions?.electron !== undefined;
if (
  typeof process !== 'undefined' &&
  process.versions?.node !== undefined &&
  !isElectronRenderer
) {
  // Use AsyncLocalStorage in Node.js (including jsdom tests and Electron main),
  // but not in Electron's sandboxed preload/renderer process.
  const { AsyncLocalStorage } = process.getBuiltinModule('node:async_hooks');
  const shared: unknown = Reflect.get(globalThis, GLOBAL_KEY);
  if (shared instanceof AsyncLocalStorage) {
    requestLocalStorage = shared;
  } else {
    const created = new AsyncLocalStorage<RequestLocalContext>();
    Reflect.set(globalThis, GLOBAL_KEY, created);
    requestLocalStorage = created;
  }
}

/**
 * Installs the shared request scope for `cb` and everything it schedules.
 * The callback may be async: AsyncLocalStorage propagates through the
 * returned promise, whose identity is preserved, not wrapped.
 */
export function runRequestStore<T>(store: RequestLocalContext, cb: () => T): T {
  if (!requestLocalStorage) {
    throw new MetaError(
      'AsyncLocalStorage is not available in this environment'
    );
  }

  return requestLocalStorage.run(store, cb);
}

export function getRequestStore(): RequestLocalContext | undefined {
  return requestLocalStorage?.getStore();
}
