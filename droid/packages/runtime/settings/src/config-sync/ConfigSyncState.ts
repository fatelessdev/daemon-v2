import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { z } from 'zod';

import { ConfigRevisionSchema } from '@factory/common/api/config-sync';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { canonicalJsonStringify } from '@factory/utils/json';

import {
  CONFIG_SYNC_BASE_SCHEMA_VERSION,
  CONFIG_SYNC_MAX_BASE_BYTES,
} from './constants';
import { ConfigSyncError } from './errors';
import {
  assertConfigDirectory,
  parseConfigDocument,
  readConfigFile,
  withConfigFileLock,
  writeConfigFile,
} from './files';
import {
  ConfigBaseRecordReadSchema,
  ConfigBaseRecordSchema,
  ConfigBaseRecordVersionSchema,
  ConfigInstallationSchema,
  ConfigRuntimeMetadataSchema,
} from './schemas';
import { equalConfigStates, parseConfigSnapshot } from './utils';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';

import type {
  ConfigBaseRecord,
  ConfigCommitGuard,
  ConfigInstallation,
  ConfigInstallationUpdate,
  ConfigCheckpointUpdate,
} from './types';

function normalizeInstallation(input: ConfigInstallation): ConfigInstallation {
  const result = ConfigInstallationSchema.safeParse(input);
  if (!result.success || !path.isAbsolute(input.location)) {
    throw new ConfigSyncError(
      'Invalid configuration installation',
      ConfigSyncFailureReason.InvalidInput
    );
  }
  const url = new URL(result.data.authority);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['http:', 'https:'].includes(url.protocol)
  ) {
    throw new ConfigSyncError(
      'Invalid configuration sync authority',
      ConfigSyncFailureReason.InvalidInput
    );
  }
  const resolved = path.resolve(result.data.location);
  return {
    ...result.data,
    authority: url.toString().replace(/\/$/, ''),
    location: process.platform === 'win32' ? resolved.toLowerCase() : resolved,
  };
}

function stateFile(installation: ConfigInstallation): string {
  return `${createHash('sha256').update(canonicalJsonStringify(installation)).digest('hex')}.json`;
}

/** Retains a base per account, authority, UUID and installation, separately from portable markers. */
export class ConfigSyncState {
  private readonly directory: string;

  constructor(directory: string) {
    if (!path.isAbsolute(directory))
      throw new ConfigSyncError(
        'Configuration sync state requires an absolute directory',
        ConfigSyncFailureReason.InvalidInput
      );
    this.directory = directory;
  }

  private async readRecord(
    installation: ConfigInstallation
  ): Promise<ConfigBaseRecord | undefined> {
    const file = await readConfigFile({
      rootPath: this.directory,
      relativePath: stateFile(installation),
      maxBytes: CONFIG_SYNC_MAX_BASE_BYTES,
      allowMissing: true,
    });
    if (!file) return undefined;
    const input = parseConfigDocument(file.bytes, z.unknown());
    const version = ConfigBaseRecordVersionSchema.safeParse(input);
    if (
      version.success &&
      version.data.schemaVersion > CONFIG_SYNC_BASE_SCHEMA_VERSION
    )
      throw new ConfigSyncError(
        'Configuration sync state requires a newer Droid version',
        ConfigSyncFailureReason.UpgradeRequired
      );
    const parsed = ConfigBaseRecordReadSchema.safeParse(input);
    if (!parsed.success)
      throw new ConfigSyncError(
        'Configuration sync document is unreadable: unsupported format',
        ConfigSyncFailureReason.InvalidRecord
      );
    const record = parsed.data;
    if (
      canonicalJsonStringify(record.installation) !==
      canonicalJsonStringify(installation)
    ) {
      throw new ConfigSyncError(
        'Configuration base belongs to another installation',
        ConfigSyncFailureReason.InvalidRecord
      );
    }
    if (!record.state.isDeleted) parseConfigSnapshot(record.state.snapshot);
    return record;
  }

  async load(
    input: ConfigInstallation,
    guard?: ConfigCommitGuard
  ): Promise<ConfigBaseRecord | undefined> {
    const installation = normalizeInstallation(input);
    await this.ensureDirectory(guard);
    const pending = this.readRecord(installation);
    return await (guard
      ? waitForCloudOperation(pending, guard.signal)
      : pending);
  }

  private async ensureDirectory(guard?: ConfigCommitGuard): Promise<void> {
    // The caller provides a private operational-state parent, never an item root.
    const parent = assertConfigDirectory(path.dirname(this.directory));
    await (guard ? waitForCloudOperation(parent, guard.signal) : parent);
    try {
      guard?.signal.throwIfAborted();
      await fs.mkdir(this.directory, { mode: 0o700, recursive: true });
    } catch (error) {
      if (error instanceof ConfigSyncError) throw error;
      throw new ConfigSyncError(
        'Configuration sync could not initialize local storage',
        ConfigSyncFailureReason.StorageUnavailable
      );
    }
    const directory = assertConfigDirectory(this.directory);
    await (guard ? waitForCloudOperation(directory, guard.signal) : directory);
  }

  /** Store a publication checkpoint without claiming ownership of a working copy. */
  async recordCheckpoint(options: ConfigCheckpointUpdate): Promise<void> {
    await this.writeCheckpoint(options, undefined);
  }

  /** Record a complete working copy; files and deletion are explicit modes. */
  async recordInstallation(options: ConfigInstallationUpdate): Promise<void> {
    const { working } = options;
    if (working.kind === 'deleted') {
      await this.writeCheckpoint(options, { isDeleted: true });
      return;
    }
    if (!path.isAbsolute(working.directory))
      throw new ConfigSyncError(
        'Configuration destination must be absolute',
        ConfigSyncFailureReason.InvalidInput
      );
    parseConfigSnapshot(working.snapshot);
    const metadata = ConfigRuntimeMetadataSchema.safeParse(
      working.snapshot.metadata
    );
    if (!metadata.success)
      throw new ConfigSyncError(
        'Invalid installed configuration metadata',
        ConfigSyncFailureReason.InvalidInput
      );
    await this.writeCheckpoint(options, {
      isDeleted: false,
      directory: working.directory,
      metadata: metadata.data,
      manifest: working.snapshot.files.map(
        ({ contentBase64: _content, ...file }) => file
      ),
    });
  }

  private async writeCheckpoint(
    {
      installation,
      remote,
      expectedRevision,
      pin,
      guard,
      pendingActivation,
    }: ConfigCheckpointUpdate,
    working: ConfigBaseRecord['working']
  ): Promise<void> {
    if (
      pin !== undefined &&
      (!ConfigRevisionSchema.safeParse(pin).success || pin !== remote.revision)
    )
      throw new ConfigSyncError(
        'Configuration revision does not match its selected pin',
        ConfigSyncFailureReason.InvalidInput
      );
    await this.retain({
      record: {
        schemaVersion: CONFIG_SYNC_BASE_SCHEMA_VERSION,
        installation,
        revision: remote.revision,
        state: remote.state,
        ...(working ? { working } : {}),
        ...(pendingActivation ? { pendingActivation } : {}),
      },
      expectedRevision,
      guard,
      pin,
    });
  }

  private async retain({
    record: input,
    expectedRevision,
    guard,
    pin,
  }: {
    record: ConfigBaseRecord;
    expectedRevision: string | undefined;
    guard: ConfigCommitGuard;
    pin?: string;
  }): Promise<void> {
    const installation = normalizeInstallation(input.installation);
    const parsed = ConfigBaseRecordSchema.safeParse({ ...input, installation });
    if (!parsed.success) {
      throw new ConfigSyncError(
        'A synchronized base requires complete retained contents',
        ConfigSyncFailureReason.InvalidInput
      );
    }
    if (!parsed.data.state.isDeleted)
      parseConfigSnapshot(parsed.data.state.snapshot);
    const record = parsed.data;
    if (
      expectedRevision !== undefined &&
      !ConfigRevisionSchema.safeParse(expectedRevision).success
    ) {
      throw new ConfigSyncError(
        'Invalid configuration installation base revision',
        ConfigSyncFailureReason.InvalidInput
      );
    }
    await this.ensureDirectory(guard);
    const target = path.join(this.directory, stateFile(record.installation));
    await withConfigFileLock(
      target,
      async () => {
        const existing = await waitForCloudOperation(
          this.readRecord(record.installation),
          guard.signal
        );
        if (
          existing?.revision !== expectedRevision ||
          (expectedRevision !== undefined &&
            BigInt(record.revision) < BigInt(expectedRevision) &&
            pin !== record.revision)
        ) {
          throw new ConfigSyncError(
            'Configuration installation base changed; reload before updating',
            ConfigSyncFailureReason.LocalChanged
          );
        }
        if (
          existing?.revision === record.revision &&
          !equalConfigStates(existing.state, record.state)
        ) {
          throw new ConfigSyncError(
            'Cannot replace an immutable base revision',
            ConfigSyncFailureReason.InvalidPayload
          );
        }
        // Older writers could retain a source observation. Preserve recognized
        // data under the lock without exposing it as a current operation input.
        const content = `${JSON.stringify({
          ...record,
          ...(existing?.source ? { source: existing.source } : {}),
        })}\n`;
        if (Buffer.byteLength(content) > CONFIG_SYNC_MAX_BASE_BYTES) {
          throw new ConfigSyncError(
            'Configuration base exceeds the local storage limit',
            ConfigSyncFailureReason.InvalidInput
          );
        }
        await waitForCloudOperation(
          assertConfigDirectory(this.directory),
          guard.signal
        );
        await waitForCloudOperation(guard.beforeCommit(), guard.signal);
        if (
          canonicalJsonStringify(
            await waitForCloudOperation(
              this.readRecord(record.installation),
              guard.signal
            )
          ) !== canonicalJsonStringify(existing)
        ) {
          throw new ConfigSyncError(
            'Configuration installation base changed before commit',
            ConfigSyncFailureReason.LocalChanged
          );
        }
        await writeConfigFile(
          target,
          content,
          guard.assertCanCommit,
          guard.signal
        );
      },
      guard.signal
    );
  }
}
