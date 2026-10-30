import fs from 'fs/promises';
import path from 'path';

import { writeFile as writeFileAtomic } from 'atomically';

import { COMPUTER_CONFIG_FILENAME } from '@factory/common/api/v0/computers';
import { HOST_CONFIG_FILENAME } from '@factory/common/host';
import {
  HostConfigSchema,
  LegacyComputerConfigSchema,
} from '@factory/droid-sdk-core/protocol/host';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import {
  COMPUTER_IDENTITY_DIRNAME,
  COMPUTER_IDENTITY_FILENAME,
} from './constants';
import { PersistedComputerIdentitySchema } from './schemas';
import { isMissingFileError } from '../../json-store/src';

import type { PersistedComputerIdentity } from './schemas';
import type {
  HostConfig,
  LegacyComputerConfig,
} from '@factory/droid-sdk-core/protocol/host';

const HOST_CONFIG_LOCK_TIMEOUT_MS = 5_000;
const HOST_CONFIG_LOCK_RETRY_MS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function acquireHostConfigLock(lockPath: string): Promise<void> {
  const deadline = Date.now() + HOST_CONFIG_LOCK_TIMEOUT_MS;
  while (true) {
    // Older daemons use this same empty-directory lock. mkdir, unlike
    // rename, cannot replace a live legacy owner.
    const acquired = await fs.mkdir(lockPath, { mode: 0o700 }).then(
      () => true,
      (error: unknown) => {
        if (getErrorCode(error) === 'EEXIST') return false;
        throw error;
      }
    );
    if (acquired) {
      return;
    }

    try {
      const stats = await fs.stat(lockPath);
      if (Date.now() - stats.mtimeMs >= HOST_CONFIG_LOCK_TIMEOUT_MS) {
        await fs.rm(lockPath, { recursive: true, force: true });
        continue;
      }
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') continue;
      throw error;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new MetaError('Timed out waiting for host config lock:', {
        path: lockPath,
      });
    }
    await sleep(Math.min(HOST_CONFIG_LOCK_RETRY_MS, remainingMs));
  }
}

export class HostConfigStore {
  readonly hostConfigPath: string;

  readonly legacyComputerConfigPath: string;

  /** Absolute path to the persisted X25519 computer identity. */
  readonly computerIdentityPath: string;

  constructor(private readonly factoryDir: string) {
    this.hostConfigPath = path.join(factoryDir, HOST_CONFIG_FILENAME);
    this.legacyComputerConfigPath = path.join(
      factoryDir,
      COMPUTER_CONFIG_FILENAME
    );
    this.computerIdentityPath = path.join(
      factoryDir,
      COMPUTER_IDENTITY_DIRNAME,
      COMPUTER_IDENTITY_FILENAME
    );
  }

  async loadHostConfig(): Promise<HostConfig | null> {
    const raw = await this.readFileIfExists(this.hostConfigPath);
    if (raw === null) return null;

    try {
      const parsed = HostConfigSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async saveHostConfig(config: HostConfig): Promise<void> {
    await this.writeJsonAtomically(this.hostConfigPath, config);
  }

  async withHostConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(path.dirname(this.hostConfigPath), {
      recursive: true,
      mode: 0o700,
    });
    const lockPath = `${this.hostConfigPath}.lock`;
    await acquireHostConfigLock(lockPath);
    try {
      return await fn();
    } finally {
      await fs.rm(lockPath, { recursive: true, force: true });
    }
  }

  async quarantineHostConfig(suffix: string): Promise<void> {
    try {
      await fs.rename(this.hostConfigPath, `${this.hostConfigPath}.${suffix}`);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return;
      throw error;
    }
  }

  async loadLegacyComputerConfig(): Promise<LegacyComputerConfig | null> {
    const raw = await this.readFileIfExists(this.legacyComputerConfigPath);
    if (raw === null) return null;

    try {
      const parsed = LegacyComputerConfigSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async saveLegacyComputerConfig(config: LegacyComputerConfig): Promise<void> {
    await this.writeJsonAtomically(this.legacyComputerConfigPath, config);
  }

  async removeLegacyComputerConfig(): Promise<void> {
    try {
      await fs.unlink(this.legacyComputerConfigPath);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return;
      throw error;
    }
  }

  /**
   * Loads and validates the persisted computer identity.
   * Returns `null` only when no identity file exists; malformed files fail.
   */
  async loadComputerIdentity(): Promise<PersistedComputerIdentity | null> {
    const raw = await this.readFileIfExists(this.computerIdentityPath);
    if (raw === null) return null;

    try {
      return PersistedComputerIdentitySchema.parse(JSON.parse(raw));
    } catch (error) {
      throw new MetaError('Computer identity is invalid', {
        path: this.computerIdentityPath,
        reason: error instanceof SyntaxError ? 'syntax' : 'schema',
      });
    }
  }

  /** Atomically persists a validated computer identity with owner-only access. */
  async saveComputerIdentity(
    identity: PersistedComputerIdentity
  ): Promise<void> {
    await this.writeJsonAtomically(this.computerIdentityPath, identity);
  }

  private async readFileIfExists(filePath: string): Promise<string | null> {
    try {
      return await fs.readFile(filePath, 'utf-8');
    } catch (error) {
      if (isMissingFileError(error, filePath)) {
        return null;
      }
      throw error;
    }
  }

  private async writeJsonAtomically(
    filePath: string,
    data: unknown
  ): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(filePath, JSON.stringify(data, null, 2), {
      mode: 0o600,
    });
  }
}
