/**
 * Portions of this file are adapted from google-gemini/gemini-cli
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/mcp/token-storage/keychain-token-storage.ts
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { logInfo, logWarn } from '@factory/logging';

import { KeyringAccessError } from './errors';

import type {
  KeyringStorageAdapter,
  KeyringStorageOptions,
  KeytarLoader,
  KeytarModule,
} from '../common/types';

type KeytarImport = KeytarModule | { default: KeytarModule };

function normalizeKeytarImport(importedKeytar: KeytarImport): KeytarModule {
  return 'default' in importedKeytar ? importedKeytar.default : importedKeytar;
}

/**
 * KeyringStorage provides secure credential storage using the OS keyring.
 *
 * Platform support:
 * - macOS: Keychain
 * - Windows: Credential Manager
 * - Linux: Secret Service (libsecret)
 *
 * This implementation uses the keytar library to interface with OS keychains.
 * Credentials stored here are encrypted and require OS-level authentication to access.
 *
 * Note: keytar is an optional native module. If it fails to load (e.g., in SEA builds
 * on unsupported platforms), reads and writes fail rather than appearing as missing data.
 *
 * Concurrency: All operations are deduplicated per key so that concurrent callers
 * share a single in-flight OS keyring call. On macOS, each keytar call can trigger
 * a Keychain permission prompt; deduplication ensures at most one prompt per
 * operation even when multiple call-sites race (e.g. React StrictMode double-
 * firing effects in the Desktop renderer).
 */
export class KeyringClient implements KeyringStorageAdapter {
  private serviceName: string;

  private keytar: KeytarModule | null = null;

  private keytarLoader: KeytarLoader | undefined;

  private disableKeyring: boolean;

  /** In-flight promise for loadKeytar() (deduplication) */
  private keytarLoadPromise: Promise<boolean> | null = null;

  /**
   * In-flight promises for get operations, keyed by account key.
   * Concurrent get() calls for the same key share a single keyring access.
   */
  private inflightGets = new Map<string, Promise<string | undefined>>();

  /**
   * Pending set operations, keyed by account key.
   *
   * Writes are serialized, not deduplicated like gets: dedup would
   * hand a second caller writing a DIFFERENT value the first write's promise,
   * so the new value would silently never reach the keyring while the caller
   * believes it persisted. For envelope keys that lie becomes ciphertext
   * encrypted with a key that was never stored, which is unrecoverable.
   */
  private pendingSets = new Map<string, Promise<void>>();

  constructor(options: KeyringStorageOptions = {}) {
    this.serviceName = options.serviceName ?? 'Factory CLI';
    this.keytarLoader = options.keytarLoader;
    this.disableKeyring = options.disableKeyring ?? false;
    if (options.keytar) {
      this.keytar = options.keytar;
      // Mark as resolved immediately so loadKeytar() short-circuits
      this.keytarLoadPromise = Promise.resolve(true);
    }
  }

  /**
   * Attempt to load the keytar native module.
   * Uses promise deduplication so concurrent callers share a single load attempt.
   * @returns true if keytar loaded successfully, false otherwise
   */
  private async loadKeytar(): Promise<boolean> {
    if (this.keytarLoadPromise) {
      return this.keytarLoadPromise;
    }

    this.keytarLoadPromise = this.doLoadKeytar();
    return this.keytarLoadPromise;
  }

  private async doLoadKeytar(): Promise<boolean> {
    if (this.disableKeyring) {
      logInfo('Keyring disabled via runtime auth config');
      return false;
    }

    // Try custom loader first (e.g., embedded keytar for CLI SEA builds)
    if (this.keytarLoader) {
      try {
        const loaded = await this.keytarLoader();
        if (loaded) {
          this.keytar = loaded;
          logInfo('Keyring storage enabled (custom loader)');
          return true;
        }
      } catch (error) {
        logWarn('Custom keytar loader failed', { error });
      }
    }

    // Fall back to standard import
    try {
      const importedKeytar = await import('keytar');
      this.keytar = normalizeKeytarImport(importedKeytar);
      logInfo('Keyring storage enabled');
      return true;
    } catch (error) {
      logWarn(
        'Failed to load keytar native module; keyring storage is unavailable.',
        { error }
      );
      return false;
    }
  }

  /**
   * Run `fn` at most once per in-flight key in `map`.
   * Concurrent callers with the same key share a single promise.
   */
  private dedup<T>(
    map: Map<string, Promise<T>>,
    key: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const existing = map.get(key);
    if (existing) {
      return existing;
    }

    const promise = fn();
    map.set(key, promise);

    const cleanup = () => {
      map.delete(key);
    };
    promise.then(cleanup, cleanup);

    return promise;
  }

  private runAccessOperation<T>(
    message: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return Promise.resolve()
      .then(operation)
      .catch((cause: unknown) => {
        // Backends that already classify their failure keep their reason.
        if (cause instanceof KeyringAccessError) throw cause;
        throw new KeyringAccessError(message, { cause });
      });
  }

  /**
   * Retrieve a value from the keyring.
   * Concurrent calls for the same key share a single keyring access.
   * @param key The key to retrieve
   * @returns The value, or undefined if not found
   * @throws Error if keyring access fails
   */
  async get(key: string): Promise<string | undefined> {
    return this.dedup(this.inflightGets, key, async () => {
      const loaded = await this.loadKeytar();
      const keytar = this.keytar;
      if (!loaded || !keytar) {
        throw new KeyringAccessError(
          'Cannot read from keyring: keytar module unavailable. Credentials cannot be read securely.'
        );
      }

      const value = await this.runAccessOperation(
        'Cannot read from keyring',
        () => keytar.getPassword(this.serviceName, key)
      );
      return value ?? undefined;
    });
  }

  /**
   * Store a value in the keyring.
   * Concurrent calls for the same key execute in order.
   * @param key The key to store under
   * @param value The value to store
   * @throws Error if keyring write fails
   */
  async set(key: string, value: string): Promise<void> {
    const pending = this.pendingSets.get(key) ?? Promise.resolve();
    // Chain past a predecessor's failure: each caller must get its own
    // write attempt and its own error, not the previous caller's rejection.
    const operation = pending
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadKeytar();
        const keytar = this.keytar;
        if (!loaded || !keytar) {
          throw new KeyringAccessError(
            'Cannot save to keyring: keytar module unavailable. Credentials cannot be stored securely.'
          );
        }

        await this.runAccessOperation('Cannot save to keyring', () =>
          keytar.setPassword(this.serviceName, key, value)
        );
      });
    this.pendingSets.set(key, operation);
    const cleanup = () => {
      if (this.pendingSets.get(key) === operation) {
        this.pendingSets.delete(key);
      }
    };
    operation.then(cleanup, cleanup);
    return operation;
  }
}
