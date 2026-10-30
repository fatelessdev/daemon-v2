import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { writeFile as writeFileAtomic } from 'atomically';

import { logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  MetaError,
  ResponseError400BadRequest,
  ResponseError409Conflict,
  ResponseError422InvalidData,
  ResponseError503ServiceUnavailable,
} from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { canonicalizePremOrigin } from './config';
import {
  PremCredentialEnvelopeSchema,
  PremCredentialRecordSchema,
  PremCredentialsSchema,
} from './schemas';
import { resolveCredentialsBaseDir } from '../../credentials/presence';
import { ENCRYPTION_KEY_LENGTH } from '../../storage/common/constants';
import {
  decrypt,
  encrypt,
  generateEncryptionKey,
} from '../../storage/common/encryption';
import { withFileLock } from '../../storage/common/fileLock';
import { EncryptionKeyFile } from '../../storage/file/EncryptionKeyFile';
import { KeyringAccessError } from '../../storage/keyring/errors';
import { KeyringClient } from '../../storage/keyring/KeyringClient';
import {
  SecurityCliKeyring,
  shouldUseSecurityCliKeyring,
} from '../../storage/keyring/SecurityCliKeyring';
import { parseJsonResponse } from '../common/parse-response';

import type { PremCredentialEnvelope, PremCredentials } from './schemas';
import type {
  PremCredentialSnapshot,
  PremCredentialTransaction,
} from './types';
import type {
  CredentialsStorageConfig,
  KeyFileStorageAdapter,
  KeyringStorageAdapter,
} from '../../storage/common/types';

interface LoadedPremRecord {
  snapshot: PremCredentialSnapshot;
  encryption?: { backend: PremCredentialEnvelope['backend']; key: Buffer };
  envelope?: PremCredentialEnvelope;
}

/**
 * One authoritative encrypted record per profile/deployment. Backend selection
 * is persisted alongside ciphertext, so a keyring outage cannot revive old tokens.
 */
export class PremCredentialStore {
  readonly origin: string;

  private readonly directory: string;

  private readonly filePath: string;

  private readonly account: string;

  private readonly config: Readonly<CredentialsStorageConfig>;

  private readonly keyFile: KeyFileStorageAdapter;

  private readonly keyring: KeyringStorageAdapter;

  private readonly securityCli: KeyringStorageAdapter;

  /** Keys are retained across logout. */
  private cachedKey?: {
    backend: PremCredentialEnvelope['backend'];
    key: Buffer;
  };

  constructor(origin: string, config: CredentialsStorageConfig = {}) {
    this.config = Object.freeze({ ...config });
    this.origin = canonicalizePremOrigin(origin);
    const deploymentKey = createHash('sha256')
      .update(this.origin)
      .digest('hex');
    this.directory = path.resolve(
      resolveCredentialsBaseDir(config),
      'prem-auth',
      deploymentKey
    );
    this.filePath = path.join(this.directory, 'credentials.json');
    this.account = `${config.keyringAccount ?? 'prem-auth'}-${createHash('sha256').update(this.directory).digest('hex')}`;
    this.keyFile =
      config.keyFileStorage ??
      new EncryptionKeyFile(path.join(this.directory, 'credentials.key'));
    this.keyring =
      config.keyringStorage ??
      new KeyringClient({
        serviceName: config.keyringService,
        keytarLoader: config.keytarLoader,
      });
    this.securityCli =
      config.securityCliStorage ??
      new KeyringClient({
        serviceName: config.keyringService,
        keytar: new SecurityCliKeyring(),
      });
  }

  private secureStorage(
    backend: 'keyring' | 'security-cli'
  ): KeyringStorageAdapter {
    if (this.config.disableKeyring) {
      throw new ResponseError503ServiceUnavailable(
        'The saved Prem credentials require secure storage.'
      );
    }
    return backend === 'security-cli' ? this.securityCli : this.keyring;
  }

  private async loadKey(
    backend: PremCredentialEnvelope['backend']
  ): Promise<Buffer> {
    if (this.cachedKey?.backend === backend) return this.cachedKey.key;
    const stored =
      backend === 'keyfile'
        ? await this.keyFile.load()
        : await this.secureStorage(backend).get(this.account);
    const key =
      typeof stored === 'string' ? Buffer.from(stored, 'base64') : stored;
    if (!key || key.length !== ENCRYPTION_KEY_LENGTH) {
      throw new ResponseError503ServiceUnavailable(
        'The Prem credential encryption key is unavailable.'
      );
    }
    this.cachedKey = { backend, key };
    return key;
  }

  private async createKey(): Promise<{
    backend: PremCredentialEnvelope['backend'];
    key: Buffer;
  }> {
    if (!this.config.disableKeyring) {
      const backend = shouldUseSecurityCliKeyring(this.config)
        ? 'security-cli'
        : 'keyring';
      try {
        const adapter = this.secureStorage(backend);
        const existing = await adapter.get(this.account);
        const key = existing
          ? Buffer.from(existing, 'base64')
          : generateEncryptionKey();
        if (key.length !== ENCRYPTION_KEY_LENGTH) {
          throw new ResponseError422InvalidData(
            'The Prem credential encryption key is invalid.'
          );
        }
        if (!existing) await adapter.set(this.account, key.toString('base64'));
        const verified = await this.loadKey(backend);
        if (!verified.equals(key)) {
          throw new ResponseError422InvalidData(
            'The Prem credential encryption key could not be verified.'
          );
        }
        return { backend, key };
      } catch (error) {
        if (!(error instanceof KeyringAccessError)) throw error;
        // This path is only used when no credential record exists.
        logWarn('Prem secure storage unavailable for initial credentials', {
          cause: error,
        });
      }
    }
    const key = (await this.keyFile.load()) ?? generateEncryptionKey();
    await this.keyFile.save(key);
    this.cachedKey = { backend: 'keyfile', key };
    return { backend: 'keyfile', key };
  }

  private async readRecord(): Promise<LoadedPremRecord> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT')
        return { snapshot: { credentials: null } };
      throw error;
    }
    const envelope = parseJsonResponse(
      text,
      PremCredentialEnvelopeSchema,
      'Prem credential envelope',
      HttpStatusCode.InvalidData
    );
    const key = await this.loadKey(envelope.backend);
    const record = parseJsonResponse(
      decrypt(envelope.ciphertext, key),
      PremCredentialRecordSchema,
      'Prem credentials',
      HttpStatusCode.InvalidData
    );
    if (
      record.credentials?.origin !== undefined &&
      record.credentials.origin !== this.origin
    ) {
      throw new ResponseError400BadRequest(
        'The Prem credentials belong to a different deployment.'
      );
    }
    return {
      snapshot: record,
      envelope,
      encryption: { backend: envelope.backend, key },
    };
  }

  /** Take a revision snapshot before a candidate login, without initializing storage. */
  async load(): Promise<PremCredentialSnapshot> {
    return (await this.readRecord()).snapshot;
  }

  /** All session mutations, including network refresh, run under this lock. */
  async withSessionLock<T>(
    operation: (transaction: PremCredentialTransaction) => Promise<T>
  ): Promise<T> {
    return await withFileLock(
      path.join(this.directory, 'session.lock'),
      async () => {
        const record = await this.readRecord();
        let encryption = record.encryption;
        let active = true;
        const transaction: PremCredentialTransaction = {
          snapshot: record.snapshot,
          save: async (credentials) => {
            if (!active)
              throw new MetaError('The Prem credential transaction has ended.');
            const parsed =
              credentials === null
                ? null
                : PremCredentialsSchema.safeParse(credentials);
            if (
              parsed !== null &&
              (!parsed.success || parsed.data.origin !== this.origin)
            ) {
              throw new ResponseError422InvalidData(
                'The Prem credentials are invalid for this deployment.'
              );
            }
            encryption ??= await this.createKey();
            const snapshot = {
              ...transaction.snapshot,
              revision: randomUUID(),
              credentials: parsed?.data ?? null,
            };
            const envelope: PremCredentialEnvelope = {
              ...record.envelope,
              version: 1,
              backend: encryption.backend,
              ciphertext: encrypt(JSON.stringify(snapshot), encryption.key),
            };
            await writeFileAtomic(this.filePath, JSON.stringify(envelope), {
              mode: 0o600,
              fsync: true,
            });
            transaction.snapshot = snapshot;
          },
        };
        try {
          return await operation(transaction);
        } finally {
          active = false;
        }
      },
      { waitMs: 60_000, reclaimStaleWhileAlive: false }
    );
  }

  /** Explicit credential publication, separate from deployment activation. */
  async replace(input: {
    credentials: PremCredentials;
    expectedRevision?: string;
  }): Promise<void> {
    await this.withSessionLock(async (transaction) => {
      if (transaction.snapshot.revision !== input.expectedRevision) {
        throw new ResponseError409Conflict(
          'The Prem session changed. Start login again.'
        );
      }
      await transaction.save(input.credentials);
    });
  }
}
