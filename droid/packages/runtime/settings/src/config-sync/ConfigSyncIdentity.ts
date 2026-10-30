import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

import {
  CONFIG_SYNC_MARKER_FILE_NAME,
  CONFIG_SYNC_MARKER_SCHEMA_VERSION,
  ConfigFilePathSchema,
  ConfigItemIdSchema,
  ConfigSyncMarkerSchema,
} from '@factory/common/api/config-sync';
import { MetaError } from '@factory/common/errors';
import { canonicalJsonStringify } from '@factory/utils/json';

import { CONFIG_SYNC_MAX_MARKER_BYTES } from './constants';
import {
  assertConfigDirectory,
  parseConfigDocument,
  readConfigFile,
  readConfigFileSync,
  withConfigFileLock,
  writeConfigFile,
} from './files';
import { arePathsEqual } from '../../../shell/src/path-comparison';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';

import type {
  ConfigIdentity,
  ConfigIdentityBinding,
  ConfigIdentityLocation,
  ConfigIdentityRename,
  ConfigIdentityUpdate,
  ConfigCommitGuard,
} from './types';
import type {
  ConfigItemCategory,
  ConfigSyncMarker,
} from '@factory/common/api/config-sync';

function equalIdentity(
  left: ConfigIdentity | undefined,
  right: ConfigIdentity | undefined
): boolean {
  if (!left || !right) return left === right;
  return (
    left.category === right.category &&
    left.itemId.toLowerCase() === right.itemId.toLowerCase()
  );
}

function getBinding(
  marker: ConfigSyncMarker | undefined,
  location: ConfigIdentityLocation
): ConfigIdentity | undefined {
  if (!marker) return undefined;
  if ('itemId' in marker) {
    if (location.bindingPath !== undefined)
      throw new MetaError('Directory already belongs to an item');
    return { itemId: marker.itemId.toLowerCase(), category: marker.category };
  }
  if (location.bindingPath === undefined)
    throw new MetaError('Directory contains loose-file bindings');
  const binding = Object.hasOwn(marker.items, location.bindingPath)
    ? marker.items[location.bindingPath]
    : undefined;
  return binding
    ? { itemId: binding.itemId.toLowerCase(), category: binding.category }
    : undefined;
}

function markerPath(location: ConfigIdentityLocation): string {
  if (
    !path.isAbsolute(location.directory) ||
    (location.bindingPath !== undefined &&
      !ConfigFilePathSchema.safeParse(location.bindingPath).success)
  ) {
    throw new MetaError('Invalid configuration identity location');
  }
  return path.join(location.directory, CONFIG_SYNC_MARKER_FILE_NAME);
}

async function readMarker(
  location: ConfigIdentityLocation
): Promise<ConfigSyncMarker | undefined> {
  markerPath(location);
  const file = await readConfigFile({
    rootPath: location.directory,
    relativePath: CONFIG_SYNC_MARKER_FILE_NAME,
    maxBytes: CONFIG_SYNC_MAX_MARKER_BYTES,
    allowMissing: true,
  });
  return file
    ? parseConfigDocument(file.bytes, ConfigSyncMarkerSchema)
    : undefined;
}

async function saveMarker({
  location,
  next,
  expected,
  guard,
}: {
  location: ConfigIdentityLocation;
  next: ConfigSyncMarker;
  expected: ConfigSyncMarker | undefined;
  guard?: ConfigCommitGuard;
}): Promise<void> {
  const parsed = ConfigSyncMarkerSchema.safeParse(next);
  if (!parsed.success)
    throw new MetaError('Configuration identity bindings conflict');
  const content = `${JSON.stringify(parsed.data, null, 2)}\n`;
  if (Buffer.byteLength(content) > CONFIG_SYNC_MAX_MARKER_BYTES) {
    throw new MetaError('Configuration identity marker is too large');
  }
  const prepare = async () => {
    await assertConfigDirectory(location.directory);
    await guard?.beforeCommit();
    return await readMarker(location);
  };
  const current = await (guard
    ? waitForCloudOperation(prepare(), guard.signal)
    : prepare());
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(expected)) {
    throw new MetaError('Configuration identity marker changed before commit');
  }
  await writeConfigFile(
    markerPath(location),
    content,
    guard?.assertCanCommit,
    guard?.signal
  );
}

/** Local UUID bindings grant no authority. All mutations are explicit and compare the old identity. */
export class ConfigSyncIdentity {
  /** Recheck the selected binding without yielding between final validation and publication. */
  assertMatches(
    location: ConfigIdentityLocation,
    expected: ConfigIdentity
  ): void {
    markerPath(location);
    const file = readConfigFileSync({
      rootPath: location.directory,
      relativePath: CONFIG_SYNC_MARKER_FILE_NAME,
      maxBytes: CONFIG_SYNC_MAX_MARKER_BYTES,
      allowMissing: true,
    });
    const marker = file
      ? parseConfigDocument(file.bytes, ConfigSyncMarkerSchema)
      : undefined;
    if (!equalIdentity(getBinding(marker, location), expected))
      throw new MetaError('Configuration identity changed before publication');
  }

  async read(
    location: ConfigIdentityLocation,
    category: ConfigItemCategory
  ): Promise<ConfigIdentity | undefined> {
    const binding = getBinding(await readMarker(location), location);
    if (binding && binding.category !== category) {
      throw new MetaError(
        'Configuration identity category does not match the loader'
      );
    }
    return binding;
  }

  async register(
    location: ConfigIdentityLocation,
    category: ConfigItemCategory
  ): Promise<ConfigIdentity> {
    const identity = { itemId: randomUUID(), category };
    await this.relink({ location, identity, expected: undefined });
    return identity;
  }

  async fork(
    location: ConfigIdentityLocation,
    expected: ConfigIdentity
  ): Promise<ConfigIdentity> {
    const identity = { itemId: randomUUID(), category: expected.category };
    await this.relink({ location, identity, expected });
    return identity;
  }

  /** Bind a known UUID only after the caller explicitly chose relink, never by name or hash. */
  async relink({
    location,
    identity,
    expected,
    guard,
  }: ConfigIdentityUpdate): Promise<void> {
    const id = ConfigItemIdSchema.safeParse(identity.itemId);
    if (!id.success || (expected && expected.category !== identity.category)) {
      throw new MetaError('Invalid configuration relink identity');
    }
    const target = markerPath(location);
    const directory = assertConfigDirectory(location.directory);
    await (guard ? waitForCloudOperation(directory, guard.signal) : directory);
    await withConfigFileLock(
      target,
      async () => {
        const pending = readMarker(location);
        const marker = await (guard
          ? waitForCloudOperation(pending, guard.signal)
          : pending);
        if (!equalIdentity(getBinding(marker, location), expected)) {
          throw new MetaError(
            'Configuration identity changed; reload before relinking'
          );
        }
        const binding = { itemId: id.data, category: identity.category };
        const next: ConfigSyncMarker =
          location.bindingPath === undefined
            ? { schemaVersion: CONFIG_SYNC_MARKER_SCHEMA_VERSION, ...binding }
            : {
                schemaVersion: CONFIG_SYNC_MARKER_SCHEMA_VERSION,
                items: {
                  ...(marker && 'items' in marker ? marker.items : {}),
                  [location.bindingPath]: binding,
                },
              };
        await saveMarker({ location, next, expected: marker, guard });
      },
      guard?.signal
    );
  }

  /** Update a loose-file path in one marker commit; the caller owns the actual file rename. */
  async rename({
    directory,
    fromPath,
    toPath,
    expected,
    guard,
  }: ConfigIdentityRename): Promise<void> {
    const from = { directory, bindingPath: fromPath };
    const to = { directory, bindingPath: toPath };
    const target = markerPath(from);
    markerPath(to);
    await assertConfigDirectory(directory);
    await withConfigFileLock(
      target,
      async () => {
        const marker = await readMarker(from);
        if (
          !marker ||
          !('items' in marker) ||
          !equalIdentity(getBinding(marker, from), expected) ||
          (fromPath !== toPath && getBinding(marker, to) !== undefined)
        ) {
          throw new MetaError(
            'Configuration rename requires an unchanged source and free destination'
          );
        }
        const remaining = Object.fromEntries(
          Object.entries(marker.items).filter(
            ([filePath]) => filePath !== fromPath
          )
        );
        const items = {
          ...remaining,
          [toPath]: { ...expected, itemId: expected.itemId.toLowerCase() },
        };
        await saveMarker({
          location: to,
          expected: marker,
          guard,
          next: {
            schemaVersion: CONFIG_SYNC_MARKER_SCHEMA_VERSION,
            items,
          },
        });
      },
      guard?.signal
    );
  }

  /** Run over the complete discovered scope before syncing; copies need an explicit fork or relink. */
  findDuplicates(
    bindings: readonly ConfigIdentityBinding[]
  ): ConfigIdentityBinding[][] {
    const byId = new Map<string, ConfigIdentityBinding[]>();
    for (const binding of bindings) {
      const id = ConfigItemIdSchema.safeParse(binding.identity.itemId);
      if (!id.success)
        throw new MetaError('Invalid configuration identity in discovery');
      const group = byId.get(id.data) ?? [];
      if (
        !group.some(
          (entry) =>
            arePathsEqual(
              entry.location.directory,
              binding.location.directory
            ) && entry.location.bindingPath === binding.location.bindingPath
        )
      )
        group.push(binding);
      byId.set(id.data, group);
    }
    return [...byId.values()].filter((group) => group.length > 1);
  }
}
