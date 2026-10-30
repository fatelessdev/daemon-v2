/**
 * Stores WorkOS credentials in flag-selected v2 ciphertext files.
 *
 * Secure mode uses the OS key store and falls back to the keyfile backend when
 * the key store is unusable in this session or a failed write left no secure
 * ciphertext that could shadow the keyfile login.
 * Disabled mode never touches secure storage. Writes preserve the unselected
 * ciphertext, and logout never deletes encryption keys.
 */

import { statSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';

import { writeFile as writeFileAtomic } from 'atomically';

import { getBaseEnv } from '@factory/environment';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import {
  KEYRING_CREDENTIALS_FILE,
  PLAINTEXT_CREDENTIALS_FILE,
  SECURITY_CLI_CREDENTIALS_FILE,
} from './constants';
import { CredentialsSource } from './enums';
import { resolveCredentialsBaseDir } from './presence';
import { StoredCredentialsSchema } from './schemas';
import { ENCRYPTION_KEY_LENGTH } from '../storage/common/constants';
import {
  decrypt,
  encrypt,
  generateEncryptionKey,
} from '../storage/common/encryption';
import { KeyringFailureReason } from '../storage/common/enums';
import { withFileLock } from '../storage/common/fileLock';
import { EncryptionKeyFile } from '../storage/file/EncryptionKeyFile';
import { KeyringAccessError } from '../storage/keyring/errors';
import { KeyringClient } from '../storage/keyring/KeyringClient';
import {
  SecurityCliKeyring,
  shouldUseSecurityCliKeyring,
} from '../storage/keyring/SecurityCliKeyring';

import type {
  CredentialsStorageConfig,
  KeyFileStorageAdapter,
  KeyringStorageAdapter,
  StoredCredentials,
} from '../storage/common/types';

const DEFAULT_KEYRING_SERVICE = 'Factory CLI';
const DEFAULT_KEYRING_ACCOUNT = 'auth-encryption-key';
const SECURITY_CLI_ACCOUNT = 'auth-encryption-key-security-cli';

/**
 * Environment-scoped keyring account name. Dev-tier binaries get a distinct
 * suffix (mirroring the .factory / .factory-dev directory split) so dev and
 * prod installs on one machine cannot read or overwrite each other's
 * envelope keys. Prod account names are unchanged.
 */
function scopeAccountToEnvironment(account: string): string {
  return getBaseEnv().isProductionTier ? account : `${account}-dev`;
}

function keyringFailureReason(error: unknown): KeyringFailureReason {
  return error instanceof KeyringAccessError
    ? error.reason
    : KeyringFailureReason.Unknown;
}

const PLAINTEXT_KEY_FILE = 'auth.v2.key';
const WRITE_LOCK_FILE = 'auth.v2.write.lock';

interface RefreshStorageContext {
  source: CredentialsSource;
  encryptionKey: Buffer;
  secureStorageEnabled: boolean;
}

/**
 * Persists WorkOS credentials for the CLI, Desktop, and daemon.
 *
 * Construct directly only for isolated storage roots or injected adapters;
 * production callers should use {@link getCredentialsStorage}.
 */
export class CredentialsStorage {
  private readonly baseDir: string;

  private readonly secureCredentialsPath: string;

  private readonly keyfileCredentialsPath: string;

  private readonly writeLockPath: string;

  private readonly secureStorage: KeyringStorageAdapter;

  private readonly secureAccount: string;

  private readonly secureSource: CredentialsSource;

  private readonly keyFileStorage: KeyFileStorageAdapter;

  private readonly disableKeyring: boolean;

  /** Tracks which file the credentials were loaded from */
  private source: CredentialsSource | null = null;

  /** Tracks the last logged credential source to avoid noisy repeated logs */
  private lastLoggedSource: CredentialsSource | null = null;

  /** Cached encryption key (for writes) */
  private encryptionKey: Buffer | null = null;

  /** Flag value that selected the currently loaded credential source. */
  private secureStorageEnabledForSource: boolean | null = null;

  /**
   * Why the secure key store failed in this process, or null while it is
   * usable. Once set, keyring operations are skipped to avoid repeated
   * prompts.
   */
  private secureStorageFailure: KeyringFailureReason | null = null;

  /**
   * Cached secure key to avoid repeated keyring prompts within the same
   * session.
   */
  private cachedSecureKey: Buffer | null = null;

  /**
   * The last successful load, keyed on the identity of the file it came
   * from. Every write to these files is a rename (a new inode), so a
   * matching identity means the ciphertext is unchanged and the decrypted
   * value can be served without touching the disk or the event loop.
   */
  private loaded: {
    filePath: string;
    identity: string;
    credentials: StoredCredentials;
  } | null = null;

  constructor(config: CredentialsStorageConfig = {}) {
    this.baseDir = resolveCredentialsBaseDir(config);
    this.disableKeyring = config.disableKeyring ?? false;

    this.keyfileCredentialsPath = path.join(
      this.baseDir,
      PLAINTEXT_CREDENTIALS_FILE
    );
    this.writeLockPath = path.join(this.baseDir, WRITE_LOCK_FILE);

    if (shouldUseSecurityCliKeyring(config)) {
      this.secureSource = CredentialsSource.LoginKeychainV2;
      this.secureAccount = scopeAccountToEnvironment(SECURITY_CLI_ACCOUNT);
      this.secureCredentialsPath = path.join(
        this.baseDir,
        SECURITY_CLI_CREDENTIALS_FILE
      );
      this.secureStorage =
        config.securityCliStorage ??
        new KeyringClient({
          serviceName: config.keyringService ?? DEFAULT_KEYRING_SERVICE,
          keytar: new SecurityCliKeyring(),
        });
    } else {
      this.secureSource = CredentialsSource.KeyringV2;
      this.secureAccount =
        config.keyringAccount ??
        scopeAccountToEnvironment(DEFAULT_KEYRING_ACCOUNT);
      this.secureCredentialsPath = path.join(
        this.baseDir,
        KEYRING_CREDENTIALS_FILE
      );
      this.secureStorage =
        config.keyringStorage ??
        new KeyringClient({
          serviceName: config.keyringService ?? DEFAULT_KEYRING_SERVICE,
          keytarLoader: config.keytarLoader,
          disableKeyring: this.disableKeyring,
        });
    }

    this.keyFileStorage =
      config.keyFileStorage ??
      new EncryptionKeyFile(path.join(this.baseDir, PLAINTEXT_KEY_FILE));
  }

  /**
   * Parse and validate decrypted JSON as StoredCredentials.
   */
  private parseCredentials(json: string): StoredCredentials | null {
    try {
      const parsed = JSON.parse(json);
      const result = StoredCredentialsSchema.safeParse(parsed);
      if (!result.success) {
        logWarn('Invalid credentials data in storage', { error: result.error });
        return null;
      }
      return result.data;
    } catch (err) {
      logWarn('Failed to parse credentials JSON', { cause: err });
      return null;
    }
  }

  private static fileIdentity(filePath: string): string | null {
    try {
      const stat = statSync(filePath, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  private remember(
    filePath: string,
    credentials: StoredCredentials,
    identity: string | null
  ): void {
    this.loaded = identity ? { filePath, identity, credentials } : null;
  }

  private recall(): StoredCredentials | null {
    if (
      this.loaded &&
      CredentialsStorage.fileIdentity(this.loaded.filePath) ===
        this.loaded.identity
    ) {
      return this.loaded.credentials;
    }
    this.loaded = null;
    return null;
  }

  /**
   * Read file contents, returning null if file doesn't exist.
   */
  private async readFile(filePath: string): Promise<string | null> {
    try {
      return await fs.readFile(filePath, 'utf-8');
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  /**
   * Write file atomically with secure permissions.
   */
  private async writeFile(filePath: string, data: string): Promise<void> {
    // A write to the other backend's file leaves the memoized file untouched
    // while changing which file `load` should prefer.
    this.loaded = null;
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(filePath, data, { mode: 0o600 });
  }

  private isSecureStorageEnabled(): boolean {
    return !this.disableKeyring;
  }

  /**
   * Get encryption key from the platform secure key store.
   * Returns null if the store is unavailable or the key doesn't exist.
   * Marks the store as unavailable on error (e.g., user denied access).
   * Caches the key in memory to avoid repeated keyring prompts.
   *
   * Note: Concurrent-call deduplication is handled by KeyringClient, so
   * multiple callers hitting this method in parallel will not trigger
   * multiple OS keychain prompts.
   */
  private async getSecureKey(): Promise<Buffer | null> {
    if (this.cachedSecureKey) {
      return this.cachedSecureKey;
    }

    if (this.secureStorageFailure) {
      return null;
    }

    try {
      const existingKey = await this.secureStorage.get(this.secureAccount);
      if (existingKey) {
        const keyBuffer = Buffer.from(existingKey, 'base64');
        if (keyBuffer.length !== ENCRYPTION_KEY_LENGTH) {
          logWarn('Invalid secure storage key length, will regenerate', {
            value: `expected=${ENCRYPTION_KEY_LENGTH};actual=${keyBuffer.length}`,
          });
          return null;
        }
        this.cachedSecureKey = keyBuffer;
        return this.cachedSecureKey;
      }
    } catch (err) {
      this.secureStorageFailure = keyringFailureReason(err);
      logWarn('Secure key store unavailable for reading encryption key', {
        cause: err,
        reason: this.secureStorageFailure,
      });
    }
    return null;
  }

  /**
   * Get or create the encryption key in the platform secure key store.
   * Returns null if the store is unavailable (e.g., user denied access).
   *
   * Important: if getSecureKey() fails, we mark the store as unavailable and
   * do NOT attempt to create a new key. This prevents creating a secure
   * credentials file when the user has denied keychain access.
   */
  private async getOrCreateSecureKey(): Promise<Buffer | null> {
    const existingKey = await this.getSecureKey();
    if (existingKey) {
      return existingKey;
    }

    if (this.secureStorageFailure) {
      return null;
    }

    try {
      const newKey = generateEncryptionKey();
      await this.secureStorage.set(
        this.secureAccount,
        newKey.toString('base64')
      );
      const encodedKey = await this.secureStorage.get(this.secureAccount);
      const verifiedKey = encodedKey ? Buffer.from(encodedKey, 'base64') : null;
      if (!verifiedKey || !verifiedKey.equals(newKey)) {
        throw new KeyringAccessError(
          'Secure key store did not return the stored encryption key'
        );
      }
      logInfo('Generated new encryption key and stored in secure key store');
      this.cachedSecureKey = verifiedKey;
      return verifiedKey;
    } catch (err) {
      this.secureStorageFailure = keyringFailureReason(err);
      logWarn('Secure key store unavailable for creating encryption key', {
        cause: err,
        reason: this.secureStorageFailure,
      });
    }
    return null;
  }

  /**
   * Get or create encryption key from keyfile.
   */
  private async getOrCreateKeyfileKey(): Promise<Buffer> {
    const existingKey = await this.keyFileStorage.load();
    if (existingKey) {
      return existingKey;
    }

    const newKey = generateEncryptionKey();
    await this.keyFileStorage.save(newKey);
    logInfo('Generated new encryption key and stored in keyfile');
    return newKey;
  }

  /**
   * Try loading from the platform secure credentials file (envelope key in
   * the OS credential store).
   */
  private async loadFromSecureV2(): Promise<StoredCredentials | null> {
    // Identity before content: a file replaced between the two reads leaves
    // a stale identity the next load will not match, never a stale value.
    const identity = CredentialsStorage.fileIdentity(
      this.secureCredentialsPath
    );
    const content = await this.readFile(this.secureCredentialsPath);
    if (!content) return null;

    const key = await this.getSecureKey();
    if (!key) {
      logWarn('Auth credentials secure key unavailable', {
        source: this.secureSource,
        reason: 'keyring_unavailable',
      });
      return null;
    }

    try {
      const decrypted = decrypt(content, key);
      const creds = this.parseCredentials(decrypted);
      if (creds) {
        this.source = this.secureSource;
        this.encryptionKey = key;
        this.remember(this.secureCredentialsPath, creds, identity);
        return creds;
      }
    } catch (err) {
      logWarn('Auth credentials secure decrypt failed', {
        source: this.secureSource,
        reason: 'decrypt_failed',
        cause: err,
      });
    }
    return null;
  }

  /**
   * Try loading from auth.v2.file (key in auth.v2.key).
   */
  private async loadFromKeyfileV2(): Promise<StoredCredentials | null> {
    const identity = CredentialsStorage.fileIdentity(
      this.keyfileCredentialsPath
    );
    const content = await this.readFile(this.keyfileCredentialsPath);
    if (!content) return null;

    const key = await this.keyFileStorage.load();
    if (!key) {
      logWarn('auth.v2.file exists but auth.v2.key is missing', {
        name: PLAINTEXT_KEY_FILE,
        source: CredentialsSource.KeyfileV2,
        reason: 'missing_keyfile_key',
      });
      return null;
    }

    try {
      const decrypted = decrypt(content, key);
      const creds = this.parseCredentials(decrypted);
      if (creds) {
        this.source = CredentialsSource.KeyfileV2;
        this.encryptionKey = key;
        this.remember(this.keyfileCredentialsPath, creds, identity);
        return creds;
      }
    } catch (err) {
      logWarn('Auth credentials keyfile-v2 decrypt failed', {
        source: CredentialsSource.KeyfileV2,
        reason: 'decrypt_failed',
        cause: err,
      });
    }
    return null;
  }

  /**
   * Load credentials from the backend selected by the rollout flag.
   *
   * Enabled reads prefer secure credentials and fall back to keyfile
   * credentials when no readable secure source exists. Disabled reads never
   * inspect the secure file or access the OS key store.
   */
  async load(): Promise<StoredCredentials | null> {
    const recalled = this.recall();
    if (recalled) return recalled;

    const secureStorageEnabled = this.isSecureStorageEnabled();
    if (secureStorageEnabled) {
      const secureCreds = await this.loadFromSecureV2();
      if (secureCreds) {
        this.secureStorageEnabledForSource = true;
        this.logSourceChangeIfNeeded();
        return secureCreds;
      }
    }

    const keyfileCreds = await this.loadFromKeyfileV2();
    if (keyfileCreds) {
      this.secureStorageEnabledForSource = secureStorageEnabled;
      this.logSourceChangeIfNeeded();
      return keyfileCreds;
    }

    logWarn('No credentials found in the selected storage backend');
    return null;
  }

  /**
   * Log the credential source only when it changes (including first resolution).
   * The check-and-set is synchronous (no awaits) so concurrent load() calls
   * cannot both pass the guard in the same microtask.
   */
  private logSourceChangeIfNeeded(): void {
    if (this.source !== null && this.source !== this.lastLoggedSource) {
      this.lastLoggedSource = this.source;
      logInfo('Credentials source resolved', { source: this.source });
    }
  }

  /**
   * Get the log message for a given credentials source.
   */
  private getLogMessageForSource(source: CredentialsSource): string {
    switch (source) {
      case CredentialsSource.KeyringV2:
        return 'Saved credentials to auth.v2.keyring';
      case CredentialsSource.LoginKeychainV2:
        return 'Saved credentials to auth.v2.loginkeychain';
      case CredentialsSource.KeyfileV2:
        return 'Saved credentials to auth.v2.file';
      default:
        return 'Saved credentials';
    }
  }

  /**
   * Encrypt and write credentials to a file, updating instance state.
   * @param json Serialized credentials JSON
   * @param filePath Target file path
   * @param key Encryption key
   * @param source Credentials source to set
   * @param selectedWithSecureStorage Flag value for updated instance state, or
   * null when preserving state for an in-flight refresh
   */
  private async encryptAndSave(
    json: string,
    filePath: string,
    key: Buffer,
    source: CredentialsSource,
    selectedWithSecureStorage: boolean | null
  ): Promise<void> {
    await this.writeFile(filePath, encrypt(json, key));
    if (selectedWithSecureStorage !== null) {
      this.source = source;
      this.encryptionKey = key;
      this.secureStorageEnabledForSource = selectedWithSecureStorage;
    }
    logInfo(this.getLogMessageForSource(source));
  }

  private async encryptVerifyAndSave(
    json: string,
    filePath: string,
    key: Buffer,
    source: CredentialsSource
  ): Promise<void> {
    await this.writeFile(filePath, encrypt(json, key));
    const persisted = await this.readFile(filePath);
    const credentials = persisted
      ? this.parseCredentials(decrypt(persisted, key))
      : null;
    const expected = this.parseCredentials(json);
    if (
      !credentials ||
      !expected ||
      !isDeepStrictEqual(credentials, expected)
    ) {
      throw new MetaError('Secure credential ciphertext verification failed', {
        source,
      });
    }
    this.source = source;
    this.encryptionKey = key;
    this.secureStorageEnabledForSource = true;
    logInfo(this.getLogMessageForSource(source));
  }

  /** Delete a file, returning whether it existed. */
  private async deleteFile(filePath: string): Promise<boolean> {
    try {
      await fs.unlink(filePath);
      return true;
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  private async assertSafeKeyfileFallback(
    secureExists: boolean,
    cause?: unknown
  ): Promise<void> {
    // A failed key read leaves existing ciphertext untouched. A failed write
    // with a working key, or newly created ciphertext, can hide a disk login.
    const shadowsKeyfile = secureExists
      ? this.secureStorageFailure === null
      : await this.fileExists(this.secureCredentialsPath);
    if (shadowsKeyfile) {
      throw new MetaError(
        'Could not save your login: writing the secure credentials file failed, and a login saved to disk instead would be hidden behind it. Retry, or set FACTORY_DISABLE_KEYRING=1 to store credentials on disk.',
        {
          cause,
          source: this.secureSource,
          platform: process.platform,
        }
      );
    }
  }

  /**
   * Save credentials to the backend selected by the rollout flag.
   *
   * New logins (`forceNew`) use secure storage when enabled and keyfile storage
   * when disabled. Existing ciphertext for the unselected backend is preserved.
   * Refreshes write back only when their source still matches the selected
   * backend, so a stale refresh cannot cross a flag transition.
   */
  async save(
    credentials: StoredCredentials,
    options?: {
      forceNew?: boolean;
      refreshContextOverride?: RefreshStorageContext;
    }
  ): Promise<void> {
    await withFileLock(this.writeLockPath, () =>
      this.saveUnlocked(credentials, options)
    );
  }

  /**
   * Atomically reload and conditionally update existing credentials.
   *
   * The synchronous updater runs inside the existing write-lock critical
   * section, so ownership checks and payload construction cannot race another
   * credential writer. Missing credentials are never recreated. A refresh
   * passes the context it started under so the write obeys the same backend
   * selection rules as {@link save}.
   */
  updateCredentials(
    updater: (credentials: StoredCredentials) => StoredCredentials | undefined,
    options?: { refreshContextOverride?: RefreshStorageContext }
  ): Promise<'applied' | 'rejected' | 'unavailable'> {
    return withFileLock(this.writeLockPath, async () => {
      this.loaded = null;
      const credentials = await this.load();
      if (!credentials) {
        return (await this.exists()) ? 'unavailable' : 'rejected';
      }

      const updated = updater(credentials);
      if (!updated) return 'rejected';
      if (isDeepStrictEqual(updated, credentials)) return 'applied';
      return (await this.saveUnlocked(updated, options))
        ? 'applied'
        : 'rejected';
    });
  }

  /** @returns whether the credentials were written */
  private async saveUnlocked(
    credentials: StoredCredentials,
    options?: {
      forceNew?: boolean;
      refreshContextOverride?: RefreshStorageContext;
    }
  ): Promise<boolean> {
    const json = JSON.stringify(credentials);

    if (options?.forceNew) {
      const secureStorageEnabled = this.isSecureStorageEnabled();

      if (secureStorageEnabled) {
        const secureExists = await this.fileExists(this.secureCredentialsPath);
        const secureKey = await this.getOrCreateSecureKey();
        if (secureKey) {
          try {
            await this.encryptVerifyAndSave(
              json,
              this.secureCredentialsPath,
              secureKey,
              this.secureSource
            );
            return true;
          } catch (error) {
            await this.assertSafeKeyfileFallback(secureExists, error);
            logWarn('Secure credential write failed', {
              source: this.secureSource,
              cause: error,
            });
          }
        } else {
          await this.assertSafeKeyfileFallback(secureExists);
        }
        logWarn('File-backed credential storage fallback used for new login', {
          platform: process.platform,
          source: 'login',
          reason: this.secureStorageFailure ?? undefined,
        });
      }
      const keyfileKey = await this.getOrCreateKeyfileKey();
      await this.encryptAndSave(
        json,
        this.keyfileCredentialsPath,
        keyfileKey,
        CredentialsSource.KeyfileV2,
        secureStorageEnabled
      );
      return true;
    }

    // Refreshes write back to their original source while that backend remains
    // selected by the rollout flag.
    const refreshContext =
      options?.refreshContextOverride ?? this.getRefreshContext();
    const secureStorageEnabled = this.isSecureStorageEnabled();
    if (
      refreshContext &&
      refreshContext.secureStorageEnabled !== secureStorageEnabled
    ) {
      return false;
    }

    if (!refreshContext) {
      return this.saveUnlocked(credentials, { forceNew: true });
    }

    const selectedWithSecureStorage =
      options?.refreshContextOverride === undefined
        ? refreshContext.secureStorageEnabled
        : null;
    if (refreshContext.source === CredentialsSource.KeyfileV2) {
      await this.encryptAndSave(
        json,
        this.keyfileCredentialsPath,
        refreshContext.encryptionKey,
        CredentialsSource.KeyfileV2,
        selectedWithSecureStorage
      );
      return true;
    }

    await this.encryptAndSave(
      json,
      this.secureCredentialsPath,
      refreshContext.encryptionKey,
      refreshContext.source,
      selectedWithSecureStorage
    );
    return true;
  }

  /**
   * Clear credentials from the active backend without deleting key material.
   *
   * Disabled mode never inspects secure storage. Enabled mode uses the loaded
   * source when available, including a keyfile fallback.
   */
  async clear(): Promise<void> {
    await withFileLock(this.writeLockPath, async () => {
      if (!this.isSecureStorageEnabled()) {
        await this.deleteFile(this.keyfileCredentialsPath);
        return;
      }

      if (this.source === CredentialsSource.KeyfileV2) {
        await this.deleteFile(this.keyfileCredentialsPath);
        return;
      }

      if (
        this.source === CredentialsSource.KeyringV2 ||
        this.source === CredentialsSource.LoginKeychainV2
      ) {
        await this.deleteFile(this.secureCredentialsPath);
        return;
      }

      if (!(await this.deleteFile(this.secureCredentialsPath))) {
        await this.deleteFile(this.keyfileCredentialsPath);
      }
    });

    this.source = null;
    this.encryptionKey = null;
    this.secureStorageEnabledForSource = null;
  }

  /**
   * Check whether the backend selected by the rollout flag has ciphertext.
   */
  async exists(): Promise<boolean> {
    const files = this.isSecureStorageEnabled()
      ? [this.secureCredentialsPath, this.keyfileCredentialsPath]
      : [this.keyfileCredentialsPath];

    const checks = await Promise.all(
      files.map(async (file) => {
        try {
          await fs.access(file);
          return true;
        } catch (err) {
          if (getErrorCode(err) !== 'ENOENT') {
            logWarn('Credentials file not accessible', { cause: err });
          }
          return false;
        }
      })
    );
    return checks.some((exists) => exists);
  }

  /** Get the current credentials source for diagnostics. */
  getSource(): CredentialsSource | null {
    return this.source;
  }

  /**
   * Why the OS key store was unusable in this process, or null. After a
   * successful new login, a reason means the login was saved to the keyfile
   * backend instead.
   */
  getSecureStorageFailure(): KeyringFailureReason | null {
    return this.secureStorageFailure;
  }

  /**
   * Capture the loaded backend state for an in-flight token refresh.
   */
  getRefreshContext(): RefreshStorageContext | null {
    if (
      this.source === null ||
      this.encryptionKey === null ||
      this.secureStorageEnabledForSource === null
    ) {
      return null;
    }

    return {
      source: this.source,
      encryptionKey: this.encryptionKey,
      secureStorageEnabled: this.secureStorageEnabledForSource,
    };
  }
}

// Singleton instance
let credentialsStorageInstance: CredentialsStorage | null = null;

// Stored config for deferred singleton initialization
let pendingConfig: CredentialsStorageConfig | null = null;

/**
 * Configure the CredentialsStorage singleton before it's created.
 * Must be called before any getCredentialsStorage() call.
 * This is used by CLI SEA builds to inject the embedded keytar loader.
 */
export function configureCredentialsStorage(
  config: CredentialsStorageConfig
): void {
  if (credentialsStorageInstance) {
    logWarn(
      'configureCredentialsStorage called after singleton already created'
    );
    return;
  }
  pendingConfig = config;
}

/**
 * Get the singleton CredentialsStorage instance.
 */
export function getCredentialsStorage(
  config?: CredentialsStorageConfig
): CredentialsStorage {
  if (!credentialsStorageInstance) {
    credentialsStorageInstance = new CredentialsStorage({
      ...(pendingConfig ?? {}),
      ...(config ?? {}),
    });
  }
  return credentialsStorageInstance;
}
