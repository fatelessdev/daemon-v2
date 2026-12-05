import { randomUUID } from 'crypto';

import {
  createComputerIdentity,
  validateComputerIdentity,
} from '@factory/crypto/secure-channel';
import { MetaError } from '@factory/logging/errors';

import { HostConfigStore } from './HostConfigStore';

import type {
  HostIdentityAuthContext,
  HostIdentityServiceOptions,
  SaveComputerRegistrationParams,
} from './types';
import type { ComputerIdentityKeyPair } from '@factory/crypto/secure-channel';
import type {
  ComputerRegistration,
  HostConfig,
  LegacyComputerConfig,
  ResolvedHostIdentity,
} from '@factory/droid-sdk-core/protocol/host';

export class HostIdentityService {
  private readonly store: HostConfigStore;

  private readonly now: () => number;

  private readonly generateHostId: () => string;

  constructor(options: HostIdentityServiceOptions) {
    this.store = new HostConfigStore(options.factoryDir);
    this.now = options.now ?? Date.now;
    this.generateHostId = options.generateHostId ?? randomUUID;
  }

  /**
   * Loads the stable computer identity, creating and atomically persisting
   * one when absent. A malformed persisted identity fails closed and is never
   * silently replaced.
   */
  async getComputerIdentity(): Promise<ComputerIdentityKeyPair> {
    const existing = await this.store.loadComputerIdentity();
    if (existing) return await this.decodeComputerIdentity(existing);

    return await this.store.withHostConfigLock(async () => {
      const lockedExisting = await this.store.loadComputerIdentity();
      if (lockedExisting)
        return await this.decodeComputerIdentity(lockedExisting);

      const identity = await createComputerIdentity();
      await this.store.saveComputerIdentity({
        schemaVersion: 1,
        publicKey: Buffer.from(identity.publicKey).toString('base64'),
        privateKey: Buffer.from(identity.privateKey).toString('base64'),
        keyId: identity.keyId,
        algorithm: 'X25519',
      });
      return identity;
    });
  }

  private async decodeComputerIdentity(identity: {
    publicKey: string;
    privateKey: string;
    keyId: string;
  }): Promise<ComputerIdentityKeyPair> {
    const decoded = {
      publicKey: Buffer.from(identity.publicKey, 'base64'),
      privateKey: Buffer.from(identity.privateKey, 'base64'),
      keyId: identity.keyId,
    };
    try {
      await validateComputerIdentity(decoded);
    } catch (error) {
      // Validation errors may contain data derived from the private key.
      throw new MetaError('Computer identity is invalid', {
        reason:
          error instanceof Error ? 'invalid-keypair' : 'validation-failure',
      });
    }
    return decoded;
  }

  async getHostIdentity(
    authContext?: HostIdentityAuthContext | null
  ): Promise<ResolvedHostIdentity> {
    return this.resolveHostIdentity(
      await this.ensureHostConfig(authContext),
      authContext
    );
  }

  /** Reads this host's identity without initializing or migrating host.json. */
  async readExistingHostIdentity(
    authContext: HostIdentityAuthContext
  ): Promise<ResolvedHostIdentity | null> {
    const config = await this.store.loadHostConfig();
    return config ? this.resolveHostIdentity(config, authContext) : null;
  }

  private resolveHostIdentity(
    config: HostConfig,
    authContext?: HostIdentityAuthContext | null
  ): ResolvedHostIdentity {
    const computerRegistration = this.getValidComputerRegistration(
      config,
      authContext
    );

    return {
      hostId: config.hostId,
      ...(authContext && computerRegistration
        ? {
            computerRegistration: {
              computerId: computerRegistration.computerId,
              firestoreOrgId: computerRegistration.firestoreOrgId,
              userId: computerRegistration.userId,
            },
          }
        : {}),
    };
  }

  async getComputerRegistration(
    authContext: HostIdentityAuthContext
  ): Promise<ComputerRegistration | null> {
    const config = await this.ensureHostConfig(authContext);
    return this.getValidComputerRegistration(config, authContext);
  }

  async getComputerConfig(
    authContext: HostIdentityAuthContext
  ): Promise<LegacyComputerConfig | null> {
    const config = await this.ensureHostConfig(authContext);
    const registration = this.getValidComputerRegistration(config, authContext);
    if (registration) {
      return {
        computerId: registration.computerId,
        registeredAt: registration.registeredAt,
      };
    }

    if (config.computerRegistration) {
      return null;
    }

    return this.store.loadLegacyComputerConfig();
  }

  async saveComputerRegistration({
    computerId,
    authContext,
  }: SaveComputerRegistrationParams): Promise<LegacyComputerConfig> {
    const registeredAt = this.now();
    const config = await this.ensureHostConfig(authContext);
    const legacyConfig = {
      computerId,
      registeredAt,
      ...(config.provisioningId
        ? { hostId: config.hostId, provisioningId: config.provisioningId }
        : {}),
    };

    await this.store.saveHostConfig({
      ...config,
      computerRegistration: {
        computerId,
        firestoreOrgId: authContext.firestoreOrgId,
        userId: authContext.userId,
        registeredAt,
      },
    });

    await this.store.saveLegacyComputerConfig(legacyConfig);
    return legacyConfig;
  }

  async removeComputerRegistration(
    authContext: HostIdentityAuthContext
  ): Promise<void> {
    const config = await this.ensureHostConfig(authContext);
    if (!this.getValidComputerRegistration(config, authContext)) {
      return;
    }

    await this.store.saveHostConfig({
      schemaVersion: config.schemaVersion,
      hostId: config.hostId,
      createdAt: config.createdAt,
    });
    await this.store.removeLegacyComputerConfig();
  }

  async ensureHostConfig(
    authContext?: HostIdentityAuthContext | null
  ): Promise<HostConfig> {
    const existing = await this.store.loadHostConfig();
    if (existing) {
      return this.migrateLegacyRegistration(existing, authContext);
    }

    return this.store.withHostConfigLock(async () => {
      const lockedExisting = await this.store.loadHostConfig();
      if (lockedExisting) {
        return this.migrateLegacyRegistration(lockedExisting, authContext);
      }

      await this.store.quarantineHostConfig(`invalid-${this.now()}`);

      const config: HostConfig = {
        schemaVersion: 1,
        hostId: this.generateHostId(),
        createdAt: this.now(),
      };

      await this.store.saveHostConfig(config);
      return this.migrateLegacyRegistration(config, authContext);
    });
  }

  private async migrateLegacyRegistration(
    config: HostConfig,
    authContext?: HostIdentityAuthContext | null
  ): Promise<HostConfig> {
    if (config.computerRegistration || !authContext) {
      return config;
    }

    const legacyConfig = await this.store.loadLegacyComputerConfig();
    if (!legacyConfig) {
      return config;
    }

    const migrated = {
      ...config,
      computerRegistration: {
        computerId: legacyConfig.computerId,
        firestoreOrgId: authContext.firestoreOrgId,
        userId: authContext.userId,
        registeredAt: legacyConfig.registeredAt,
      },
    } satisfies HostConfig;

    await this.store.saveHostConfig(migrated);
    return migrated;
  }

  private getValidComputerRegistration(
    config: HostConfig,
    authContext?: HostIdentityAuthContext | null
  ): ComputerRegistration | null {
    const registration = config.computerRegistration;
    if (!registration) return null;
    if (!authContext) return null;

    const matchesAuth =
      registration.userId === authContext.userId &&
      registration.firestoreOrgId === authContext.firestoreOrgId;

    return matchesAuth ? registration : null;
  }
}
