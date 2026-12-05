/**
 * Stores WorkOS credentials in flag-selected v2 ciphertext files.
 *
 * Secure mode uses the OS key store and falls back to the keyfile backend when
 * the key store is unusable in this session or a failed write left no secure
 * ciphertext that could shadow the keyfile login.
 * Disabled mode never touches secure storage. Writes preserve the unselected
 * ciphertext, and logout never deletes encryption keys.
 */

import { createHash } from 'crypto';
import { statSync, unlinkSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';

import { writeFile as writeFileAtomic } from 'atomically';
import { decodeJwt } from 'jose';

import { getBaseEnv } from '@factory/environment';
import { logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';
import { retry } from '@factory/utils/function';

import { withFileLease, withFileLock } from '../../../file-lock/src';
import {
  isRegularFileWithMode,
  sameFileIdentity,
} from '../../../file-lock/src/fs';
import { ENCRYPTION_KEY_LENGTH } from '../storage/common/constants';
import {
  decrypt,
  encrypt,
  generateEncryptionKey,
} from '../storage/common/encryption';
import { KeyringFailureReason } from '../storage/common/enums';
import { EncryptionKeyFile } from '../storage/file/EncryptionKeyFile';
import { KeyringAccessError } from '../storage/keyring/errors';
import { KeyringClient } from '../storage/keyring/KeyringClient';
import {
  SecurityCliKeyring,
  shouldUseSecurityCliKeyring,
} from '../storage/keyring/SecurityCliKeyring';
import {
  KEYRING_CREDENTIALS_FILE,
  PENDING_COMMIT_FILE,
  PLAINTEXT_CREDENTIALS_FILE,
  SECURITY_CLI_CREDENTIALS_FILE,
} from './constants';
import { CredentialsSource } from './enums';
import { NewLoginSupersededError } from './errors';
import {
  hasPersistedCredentialsSync,
  resolveCredentialsBaseDir,
} from './presence';
import {
  PendingCommitSchema,
  StoredCredentialsSchema,
  WorkOSJwtPayloadSchema,
} from './schemas';

import type {
  FileIdentity,
  FileLeaseOptions,
} from '../../../file-lock/src/types';
import type {
  CredentialsStorageConfig,
  KeyFileStorageAdapter,
  KeyringStorageAdapter,
  StoredCredentials,
} from '../storage/common/types';
import type { z } from 'zod';

const DEFAULT_KEYRING_SERVICE = 'Factory CLI';
const DEFAULT_KEYRING_ACCOUNT = 'auth-encryption-key';
const SECURITY_CLI_ACCOUNT = 'auth-encryption-key-security-cli';
const CREDENTIALS_FILE_MODE = 0o600;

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
const REFRESH_LOCK_FILE = 'auth.v2.refresh.lock';
/**
 * The refresh lock is held across one refresh-token redemption: up to three
 * WorkOS requests of WORKOS_REFRESH_TIMEOUT_MS (15s) each, then the commit.
 * Its holder renews it, so however long that takes the turn stays its own. A
 * dead holder's lock is reclaimed at once. A live holder that stopped
 * renewing for `staleMs` is wedged, and a waiter that then watched the lock
 * stay expired for `takeoverWatchMs` takes it over. A waiter suspended along
 * with its holder (a sleeping laptop) starts that watch over when it wakes,
 * so the holder renews first. A waiter gives up after `waitMs`, as a
 * transient failure.
 */
const REFRESH_LOCK_TIMING: FileLeaseOptions = {
  waitMs: 60_000,
  renewMs: 2_000,
  staleMs: 20_000,
  takeoverWatchMs: 10_000,
  maxLookGapMs: 2_000,
  lookMs: 250,
};
/**
 * Reads retry saving a pending commit. A refused write can spend
 * atomically's whole rename retry (7.5s) under the write lock, so attempts
 * are spaced out and a read's attempt never waits long for that lock.
 */
const PENDING_COMMIT_RETRY_MS = 30_000;
const PENDING_COMMIT_FLUSH_WAIT_MS = 2_000;

type PendingCommit = z.infer<typeof PendingCommitSchema>;

/**
 * What the store holds, for a writer that must not undo a change it did not
 * make: the identity of each credential file, and how many times this
 * process signed in or out.
 */
interface StoreFingerprint {
  lifecycle: number;
  files: (FileIdentity | null)[];
}

/** Where the store stood when a new login's write failed. */
interface FailedNewLogin {
  store: StoreFingerprint;
  /** The WorkOS session of the login the store held then. */
  sessionId: string | undefined;
}

/** Names a stored login in a pending commit without its refresh token. */
function refreshTokenDigest(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex');
}

/** Credential write failures can carry credential data; log only the name. */
function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

/**
 * The WorkOS session a login belongs to. Its refreshes keep it; a sign-in
 * starts a new one.
 */
function workOsSessionId(
  credentials: StoredCredentials | null
): string | undefined {
  if (!credentials) return undefined;
  try {
    return WorkOSJwtPayloadSchema.pick({ sid: true }).safeParse(
      decodeJwt(credentials.access_token)
    ).data?.sid;
  } catch (error) {
    logWarn('The stored WorkOS access token could not be decoded', {
      errorName: errorName(error),
    });
    return undefined;
  }
}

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

  private readonly refreshLockPath: string;

  private readonly pendingCommitPath: string;

  private readonly refreshLockTiming: FileLeaseOptions;

  private readonly pendingCommitRetryMs: number;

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
    identity: FileIdentity;
    credentials: StoredCredentials;
  } | null = null;

  /** The pending commit file as last read, with the key that opened it. */
  private pendingLoaded: {
    identity: FileIdentity;
    key: Buffer;
    commit: PendingCommit | null;
  } | null = null;

  /**
   * A commit neither the credential file nor the pending commit file took,
   * held for this process's reads while the login it replaces, its
   * refresh token `replaces`, is current.
   */
  private unsaved: {
    replaces: string;
    credentials: StoredCredentials;
  } | null = null;

  /** No pending commit flush starts before this time. */
  private pendingFlushNotBefore = 0;

  private pendingFlush: Promise<void> | null = null;

  /** Bumped by every sign-in and sign-out in this process. */
  private lifecycle = 0;

  constructor(config: CredentialsStorageConfig = {}) {
    this.baseDir = resolveCredentialsBaseDir(config);
    this.disableKeyring = config.disableKeyring ?? false;

    this.keyfileCredentialsPath = path.join(
      this.baseDir,
      PLAINTEXT_CREDENTIALS_FILE
    );
    this.writeLockPath = path.join(this.baseDir, WRITE_LOCK_FILE);
    this.refreshLockPath = path.join(this.baseDir, REFRESH_LOCK_FILE);
    this.pendingCommitPath = path.join(this.baseDir, PENDING_COMMIT_FILE);
    this.refreshLockTiming = {
      ...REFRESH_LOCK_TIMING,
      ...config.refreshLockTiming,
    };
    this.pendingCommitRetryMs =
      config.pendingCommitRetryMs ?? PENDING_COMMIT_RETRY_MS;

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

  private static fileIdentity(filePath: string): FileIdentity | null {
    try {
      return statSync(filePath, { bigint: true });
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
    identity: FileIdentity | null
  ): void {
    this.loaded = identity ? { filePath, identity, credentials } : null;
  }

  private recall(): StoredCredentials | null {
    if (this.loaded) {
      const identity = CredentialsStorage.fileIdentity(this.loaded.filePath);
      if (identity && sameFileIdentity(identity, this.loaded.identity)) {
        return this.loaded.credentials;
      }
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
   * Whether the path resolves to the owner-only regular file every write
   * leaves. `stat` follows a symlink, as the reader and the atomic writer do.
   */
  private static async isOwnerOnlyFile(filePath: string): Promise<boolean> {
    try {
      return isRegularFileWithMode(
        await fs.stat(filePath),
        CREDENTIALS_FILE_MODE
      );
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  /**
   * Encrypt and atomically write unless the file already holds this JSON
   * value with owner-only permissions.
   */
  private async writeFile(
    filePath: string,
    json: string,
    key: Buffer
  ): Promise<void> {
    // A write to the other backend's file leaves the memoized file untouched
    // while changing which file `load` should prefer.
    this.loaded = null;
    try {
      // Check the file type before opening it: reading a FIFO waits for a
      // writer, and this runs under the credential lock.
      const persisted = (await CredentialsStorage.isOwnerOnlyFile(filePath))
        ? await this.readFile(filePath)
        : null;
      // Compare the values the file stores, not schema-parsed credentials:
      // `JSON.stringify` already dropped the candidate's explicit `undefined`
      // members, so parsing equates them with absent ones. A
      // `StoredCredentialsSchema` round-trip would instead migrate a legacy
      // top-level `region` and strip unknown keys, making two different
      // persisted shapes compare equal and skip the write that migration needs.
      if (
        persisted !== null &&
        isDeepStrictEqual(JSON.parse(decrypt(persisted, key)), JSON.parse(json))
      ) {
        return;
      }
    } catch (error) {
      // Checking, reading, or decrypting the persisted value can fail for
      // reasons the ciphertext cannot show, such as a key that no longer
      // decrypts it. Either way the comparison proved nothing, so write.
      // Failures can carry credential data, so log only the error name.
      logWarn('Credential no-op comparison failed, writing', {
        errorName: error instanceof Error ? error.name : undefined,
      });
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(filePath, encrypt(json, key), {
      mode: CREDENTIALS_FILE_MODE,
    });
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
   * Load credentials from the backend selected by the rollout flag, with any
   * pending commit for them applied (see {@link withPendingCommits}).
   *
   * Enabled reads prefer secure credentials and fall back to keyfile
   * credentials when no readable secure source exists. Disabled reads never
   * inspect the secure file or access the OS key store.
   */
  async load(): Promise<StoredCredentials | null> {
    const stored = this.recall() ?? (await this.loadStored());
    return stored && this.withPendingCommits(stored);
  }

  /** The login the selected credential file holds, as written there. */
  private async loadStored(): Promise<StoredCredentials | null> {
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

    // Every auth check while logged out lands here, so a long-running
    // process would otherwise repeat this line on each check.
    logWarnOnce(
      'no-credentials',
      'No credentials found in the selected storage backend'
    );
    return null;
  }

  /**
   * The login `stored` currently stands for. An update the credential file
   * refused is kept in the pending commit file and stands while that file
   * still holds the login it replaces; a commit held in this process (see
   * {@link keepUnsavedCommit}) stands on top of the result while it replaces
   * that. So a login a redemption rotated is never read as the spent one,
   * and a sign-in, sign-out, or newer login sets both aside.
   */
  private async withPendingCommits(
    stored: StoredCredentials
  ): Promise<StoredCredentials> {
    const pending = await this.readPendingCommit();
    const current =
      pending?.replaces === refreshTokenDigest(stored.refresh_token)
        ? pending.credentials
        : stored;
    return this.unsaved?.replaces === current.refresh_token
      ? this.unsaved.credentials
      : current;
  }

  private pendingCommitIdentity(): FileIdentity | null {
    try {
      return CredentialsStorage.fileIdentity(this.pendingCommitPath);
    } catch (error) {
      logWarn('Pending credential commit could not be inspected', {
        errorName: errorName(error),
      });
      return null;
    }
  }

  /**
   * The pending commit beside the credential file just loaded, opened with
   * that file's key. Anything there but an owner-only file that key opens is
   * no commit.
   */
  private async readPendingCommit(): Promise<PendingCommit | null> {
    const key = this.encryptionKey;
    const identity = this.pendingCommitIdentity();
    if (!identity || !key) {
      this.pendingLoaded = null;
      return null;
    }
    if (
      this.pendingLoaded &&
      sameFileIdentity(identity, this.pendingLoaded.identity) &&
      this.pendingLoaded.key.equals(key)
    ) {
      return this.pendingLoaded.commit;
    }
    let commit: PendingCommit | null = null;
    try {
      // Checked before opening: reading a FIFO would wait for a writer.
      if (await CredentialsStorage.isOwnerOnlyFile(this.pendingCommitPath)) {
        const content = await this.readFile(this.pendingCommitPath);
        const parsed =
          content === null
            ? null
            : PendingCommitSchema.safeParse(JSON.parse(decrypt(content, key)));
        commit = parsed?.success ? parsed.data : null;
      } else {
        logWarn('Pending credential commit is not an owner-only file');
      }
    } catch (error) {
      logWarn('Pending credential commit could not be read', {
        errorName: errorName(error),
      });
    }
    this.pendingLoaded = { identity, key, commit };
    return commit;
  }

  /**
   * Keep an update the credential file refused beside it, bound to the login
   * that file holds, `stored`, and encrypted with its key.
   *
   * @throws `cause` when the pending commit file cannot be written either
   */
  private async writePendingCommit(
    stored: StoredCredentials,
    updated: StoredCredentials,
    key: Buffer | null,
    cause: unknown
  ): Promise<void> {
    this.pendingFlushNotBefore = Date.now() + this.pendingCommitRetryMs;
    if (!key) throw cause;
    const commit: PendingCommit = {
      replaces: refreshTokenDigest(stored.refresh_token),
      credentials: updated,
    };
    try {
      await this.writeFile(this.pendingCommitPath, JSON.stringify(commit), key);
    } catch (error) {
      logWarn('Pending credential commit write failed', {
        errorName: errorName(error),
      });
      throw cause;
    }
    // The update was built on anything this process held, so the file now
    // carries it.
    this.unsaved = null;
  }

  /**
   * Forget pending commits once the credential file holds what they carried,
   * a newer login, or none. A pending commit file that cannot be removed
   * names a login the credential file no longer holds, so reads pass it by
   * and the next attempt to save it removes it.
   */
  private dropPendingCommits(): void {
    this.unsaved = null;
    try {
      this.deleteFile(this.pendingCommitPath);
      this.pendingFlushNotBefore = 0;
    } catch (error) {
      logWarn('Pending credential commit could not be removed', {
        errorName: errorName(error),
      });
    }
  }

  /**
   * Hold, in this process, a commit the store did not take: a redemption
   * WorkOS already rotated, which must not be lost. Reads answer with it
   * while the login whose refresh token is `replacedRefreshToken`, as
   * {@link load} returns it, is current, and {@link flushPendingCommit}
   * retries saving it.
   */
  keepUnsavedCommit(
    replacedRefreshToken: string,
    credentials: StoredCredentials
  ): void {
    this.unsaved = {
      // Held on top of an earlier one, it replaces what that one replaced.
      replaces:
        this.unsaved?.credentials.refresh_token === replacedRefreshToken
          ? this.unsaved.replaces
          : replacedRefreshToken,
      credentials,
    };
  }

  /**
   * Retry saving a pending commit, kept beside the credential file or held
   * in this process, to the credential file while the login it replaces is
   * current. Reads start it without waiting for it: it never rejects, does
   * nothing when nothing is pending, and spaces attempts out.
   */
  flushPendingCommit(): Promise<void> {
    if (this.pendingFlush) return this.pendingFlush;
    if (
      Date.now() < this.pendingFlushNotBefore ||
      (!this.unsaved && !this.pendingCommitIdentity())
    ) {
      return Promise.resolve();
    }
    this.pendingFlushNotBefore = Date.now() + this.pendingCommitRetryMs;
    const flush = withFileLock(
      this.writeLockPath,
      () => this.updateUnlocked((current) => current),
      { waitMs: PENDING_COMMIT_FLUSH_WAIT_MS }
    )
      .then(
        () => undefined,
        (error: unknown) => {
          logWarn('Pending credential commit could not be saved yet', {
            errorName: errorName(error),
          });
        }
      )
      .finally(() => {
        this.pendingFlush = null;
      });
    this.pendingFlush = flush;
    return flush;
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
    await this.writeFile(filePath, json, key);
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
    await this.writeFile(filePath, json, key);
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
  private deleteFile(filePath: string): boolean {
    try {
      unlinkSync(filePath);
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
      this.replaceUnlocked(credentials, options)
    );
  }

  /**
   * Save a new login, retrying a write that failed: the sign-in code its
   * tokens came from is spent, so a failed write would lose the login. A
   * retry writes only while the store holds the login the failed write left,
   * untouched or only refreshed since; a sign-out or another sign-in since
   * then is newer than this login, and the retry must not undo it.
   *
   * @throws NewLoginSupersededError when that happened
   */
  async saveNewLogin(
    credentials: StoredCredentials,
    { attempts, retryDelayMs }: { attempts: number; retryDelayMs: number }
  ): Promise<void> {
    let failedAt: FailedNewLogin | null = null;
    const attempt = retry(
      () =>
        withFileLock(this.writeLockPath, async () => {
          if (failedAt && !(await this.holdsLoginLeftBy(failedAt))) {
            throw new NewLoginSupersededError();
          }
          try {
            await this.replaceUnlocked(credentials, { forceNew: true });
          } catch (error) {
            failedAt = {
              store: this.fingerprint(),
              sessionId: await this.storedSessionId(),
            };
            throw error;
          }
        }),
      {
        retries: attempts,
        delay: retryDelayMs,
        logRetryWarnings: false,
        isRetryableError: (error) =>
          !(error instanceof NewLoginSupersededError),
        onBeforeRetry: (error) =>
          logWarn('Saving the new login failed; retrying', { cause: error }),
      }
    );
    await attempt();
  }

  /** Save, then settle what the saved login supersedes. */
  private async replaceUnlocked(
    credentials: StoredCredentials,
    options?: {
      forceNew?: boolean;
      refreshContextOverride?: RefreshStorageContext;
    }
  ): Promise<void> {
    if (!(await this.saveUnlocked(credentials, options))) return;
    if (options?.forceNew) this.lifecycle++;
    this.dropPendingCommits();
  }

  /**
   * Whether the store holds the login a failed new-login write left there:
   * untouched, or refreshed since by any process, which keeps its WorkOS
   * session. A sign-out or a sign-in ends or replaces that session.
   */
  private async holdsLoginLeftBy(failedAt: FailedNewLogin): Promise<boolean> {
    if (this.isFingerprint(failedAt.store)) return true;
    return (
      failedAt.sessionId !== undefined &&
      this.lifecycle === failedAt.store.lifecycle &&
      (await this.storedSessionId()) === failedAt.sessionId
    );
  }

  /** The WorkOS session of the stored login; undefined when unreadable. */
  private async storedSessionId(): Promise<string | undefined> {
    try {
      return workOsSessionId(await this.load());
    } catch (error) {
      logWarn('The stored login could not be read', {
        errorName: errorName(error),
        errnoCode: getErrorCode(error),
      });
      return undefined;
    }
  }

  private fingerprint(): StoreFingerprint {
    return {
      lifecycle: this.lifecycle,
      files: [this.secureCredentialsPath, this.keyfileCredentialsPath].map(
        (filePath) => CredentialsStorage.fileIdentity(filePath)
      ),
    };
  }

  private isFingerprint(expected: StoreFingerprint): boolean {
    const current = this.fingerprint();
    return (
      current.lifecycle === expected.lifecycle &&
      current.files.every((identity, index) => {
        const other = expected.files[index] ?? null;
        return identity === null || other === null
          ? identity === other
          : sameFileIdentity(identity, other);
      })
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
   *
   * The updater sees the credentials as {@link load} returns them. An update
   * the credential file refuses (on Windows, a rename refused while a scanner
   * or another process holds the file) is kept beside it in the pending
   * commit file, which every reader applies, and is applied; this rejects
   * only when neither file could be written.
   */
  updateCredentials(
    updater: (credentials: StoredCredentials) => StoredCredentials | undefined,
    options?: { refreshContextOverride?: RefreshStorageContext }
  ): Promise<'applied' | 'rejected' | 'unavailable'> {
    return withFileLock(this.writeLockPath, () =>
      this.updateUnlocked(updater, options)
    );
  }

  private async updateUnlocked(
    updater: (credentials: StoredCredentials) => StoredCredentials | undefined,
    options?: { refreshContextOverride?: RefreshStorageContext }
  ): Promise<'applied' | 'rejected' | 'unavailable'> {
    this.loaded = null;
    const stored = await this.loadStored();
    if (!stored) {
      if (await this.exists()) return 'unavailable';
      // With no credential file left, a pending commit updates no login: a
      // later sign-in carries tokens it cannot match. One a sign-out could
      // not remove still carries a live token, as signing out ends no session.
      if (!hasPersistedCredentialsSync({ baseDir: this.baseDir })) {
        this.dropPendingCommits();
      }
      return 'rejected';
    }
    const key = this.encryptionKey;

    const updated = updater(await this.withPendingCommits(stored));
    if (!updated) return 'rejected';
    let saved: boolean;
    try {
      saved = await this.saveUnlocked(updated, options);
    } catch (error) {
      await this.writePendingCommit(stored, updated, key, error);
      logWarn(
        'Credential update kept beside the credential file that refused it',
        { errorName: errorName(error), errnoCode: getErrorCode(error) }
      );
      return 'applied';
    }
    if (!saved) return 'rejected';
    this.dropPendingCommits();
    return 'applied';
  }

  /**
   * Run `redeem` while no other process redeems the stored refresh token.
   * WorkOS ends the whole session when one refresh token is redeemed twice,
   * and the CLI, the daemon, its sessions and Desktop all refresh this
   * store, so they take turns. The turn is a lease this process renews
   * while `redeem` runs (see {@link REFRESH_LOCK_TIMING}). Taken before the
   * write lock, never under it.
   *
   * @throws FileLockTimeoutError when another process kept the turn
   */
  withRefreshLock<T>(redeem: () => Promise<T>): Promise<T> {
    return withFileLease(this.refreshLockPath, redeem, this.refreshLockTiming);
  }

  /** @returns whether the save was accepted, including unchanged credentials */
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
   * source when available, including a keyfile fallback. A login in a file
   * this does not select stays, and can be what loads next.
   *
   * The credential file is removed first, so a removal that fails leaves the
   * login standing with its pending commit, never its spent tokens alone. A
   * pending commit this cannot remove then names no stored login: reads pass
   * it by, and the next attempt to save one removes it.
   *
   * The file is selected from the source recorded when the removal runs.
   * After a completed removal the recorded source is reset before
   * `onCleared`, inside the write lock and with no await between them; a
   * later clear selects from its then-current source. `onCleared` runs
   * after a completed clear, one that found no file to delete included,
   * and not after a removal that failed.
   */
  async clear(onCleared?: () => undefined): Promise<void> {
    await withFileLock(this.writeLockPath, async () => {
      this.lifecycle++;
      this.deleteActiveCiphertext();
      this.dropPendingCommits();
      this.source = null;
      this.encryptionKey = null;
      this.secureStorageEnabledForSource = null;
      onCleared?.();
    });
  }

  private deleteActiveCiphertext(): void {
    if (!this.isSecureStorageEnabled()) {
      this.deleteFile(this.keyfileCredentialsPath);
      return;
    }

    if (this.source === CredentialsSource.KeyfileV2) {
      this.deleteFile(this.keyfileCredentialsPath);
      return;
    }

    if (
      this.source === CredentialsSource.KeyringV2 ||
      this.source === CredentialsSource.LoginKeychainV2
    ) {
      this.deleteFile(this.secureCredentialsPath);
      return;
    }

    if (!this.deleteFile(this.secureCredentialsPath)) {
      this.deleteFile(this.keyfileCredentialsPath);
    }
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
