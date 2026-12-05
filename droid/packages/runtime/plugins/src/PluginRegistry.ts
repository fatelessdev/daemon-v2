import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  writeFile as writeFileAtomic,
  writeFileSync as writeFileAtomicSync,
} from 'atomically';
import { z } from 'zod';

import {
  InstalledPluginEntry,
  InstalledPluginEntrySchema,
  InstalledPluginsRegistry,
  InstalledPluginsRegistrySchema,
  KnownMarketplacesRegistry,
  MarketplaceEntry,
  MarketplaceEntrySchema,
} from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode, isErrnoException } from '@factory/utils/errors';
import { toClassifiedError } from '@factory/utils/settings';

import { withFileLock } from '../../file-lock/src';
import {
  INSTALLED_PLUGINS_DIR,
  INSTALLED_PLUGINS_FILE,
  KNOWN_MARKETPLACES_DIR,
  KNOWN_MARKETPLACES_FILE,
  PLUGIN_SCOPE_PRECEDENCE_RANK,
  PLUGINS_DIR,
} from './constants';
import { formatPluginId } from './pluginId';

import type { PluginOperationOptions } from './types';

/**
 * Creates a plugin's data directory just before a process that uses it
 * starts, as Claude Code does. The process still starts when this fails.
 */
export async function ensurePluginDataDir(dataPath: string): Promise<void> {
  try {
    await fs.promises.mkdir(dataPath, { recursive: true });
  } catch (error) {
    logWarn('Failed to create plugin data directory', {
      cause: toClassifiedError(
        error,
        'Plugin data directory could not be created'
      ),
    });
  }
}

const MARKETPLACES_DIR = 'marketplaces';
const CACHE_DIR = 'cache';
const DATA_DIR = 'data';
const UNREADABLE_REGISTRY_SUFFIX = '.unreadable';
const MIGRATED_REGISTRY_SUFFIX = '.migrated';
const ENTRY_FILE_SUFFIX = '.json';
const INSTALLED_PLUGINS_SCHEMA_VERSION = 1;
const INSTALLED_PLUGINS_LOCK_WAIT_MS = 10_000;
const INSTALLED_PLUGINS_LOCK_STALE_MS = 30_000;
const MARKETPLACE_LOCK_WAIT_MS = 60_000;
const MARKETPLACE_LOCK_STALE_MS = 5 * 60_000;
// Built on first comparison: the module evaluates on the daemon's ready path.
let marketplaceNameCollator: Intl.Collator | undefined;

function getMarketplaceNameCollator(): Intl.Collator {
  marketplaceNameCollator ??= new Intl.Collator('en-US', {
    usage: 'search',
    sensitivity: 'accent',
  });
  return marketplaceNameCollator;
}

/**
 * Whether two marketplace names refer to the same marketplace, comparing
 * NFKC-normalized names with case-insensitive (accent-sensitive) collation so
 * persisted registrations and plugin IDs match configured names that differ
 * only in case or Unicode form. This is name equivalence, not exact string
 * equality, and says nothing about source identity: equivalently named
 * marketplaces can still point at different sources.
 */
export function areMarketplaceNamesEquivalent(
  left: string,
  right: string
): boolean {
  return (
    getMarketplaceNameCollator().compare(
      left.normalize('NFKC'),
      right.normalize('NFKC')
    ) === 0
  );
}

// Envelope-only schema for legacy registry recovery: entry values stay
// `unknown` so per-entry recovery can keep valid entries while dropping
// corrupt siblings.
const InstalledPluginsEnvelopeSchema = z.object({
  schemaVersion: z.number().catch(INSTALLED_PLUGINS_SCHEMA_VERSION),
  plugins: z.record(z.unknown()),
});

// One registry entry per file. The key lives inside the envelope; the file
// name is a derived slot, so nothing ever parses a name back into a key.
const MarketplaceEntryFileSchema = z.object({
  name: z.string().min(1),
  entry: MarketplaceEntrySchema,
});

const InstalledPluginEntryFileSchema = z.object({
  schemaVersion: z.number().catch(INSTALLED_PLUGINS_SCHEMA_VERSION),
  pluginId: z.string().min(1),
  entry: InstalledPluginEntrySchema,
});

/**
 * A record with no prototype, so a reserved key such as `__proto__` is an
 * ordinary entry. Marketplace names and plugin IDs are user-chosen, and both
 * registries key on them. `Object.create(null)` types as `any`; the annotated
 * return is its one boundary.
 */
function emptyNullPrototypeRecord<V>(): Record<string, V> {
  return Object.create(null);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyInstalledPluginsRegistry(): InstalledPluginsRegistry {
  return {
    schemaVersion: INSTALLED_PLUGINS_SCHEMA_VERSION,
    plugins: emptyNullPrototypeRecord<InstalledPluginEntry[]>(),
  };
}

/** A decode plus whether the value it returned represents the whole file. */
type Decoded<T> = { registry: T; isIncomplete: boolean };

/**
 * `known-marketplaces` stores configured marketplace sources.
 * `installed-plugins` stores plugin installations at each settings scope.
 */
type RegistryKind = 'known-marketplaces' | 'installed-plugins';

/**
 * Where one registry kind lives on disk: the legacy whole-document file and
 * the per-entry directory that supersedes it. A load reads exactly these.
 */
type RegistryStorage = {
  file: string;
  entryDir: string;
};

/**
 * One legacy whole-document registry file: where it lives and how it decodes.
 * Telemetry records `kind` as its `sourceType`, never as a file path or
 * per-registry message. Each failure site keeps one static literal naming its
 * stage (EH-006), and `check:unique-messages` keeps those literals distinct.
 */
type LegacyRegistryFile<T> = {
  kind: RegistryKind;
  path: string;
  empty: () => T;
  decode: (value: unknown) => Decoded<T>;
};

/**
 * The digest of the exact key keeps distinct keys in distinct slots even
 * where the filesystem folds case or the slug maps two keys alike. Readers
 * never parse the name, so the slug is only for humans.
 */
function slotName(exactKey: string, label: string): string {
  const digest = createHash('sha256')
    .update(exactKey, 'utf8')
    .digest('hex')
    .slice(0, 12);
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug.length > 0 ? `${slug}-${digest}` : digest;
}

function entryFileName(exactKey: string, label: string): string {
  return `${slotName(exactKey, label)}${ENTRY_FILE_SUFFIX}`;
}

// The empty-key guards keep a mutation from writing an envelope the entry
// schemas' `min(1)` would silently drop on every subsequent read.
function marketplaceEntryFileName(name: string): string {
  if (name.length === 0) {
    throw new MetaError('Marketplace name must not be empty', {
      type: 'known-marketplaces',
    });
  }
  return entryFileName(name, name);
}

function installedPluginEntryFileName(
  pluginId: string,
  scope: SettingsLevel
): string {
  if (pluginId.length === 0) {
    throw new MetaError('Plugin ID must not be empty', {
      type: 'installed-plugins',
    });
  }
  // NUL cannot appear in a plugin ID or a scope, so the joined key cannot
  // collide across (pluginId, scope) pairs.
  return entryFileName(`${pluginId}\u0000${scope}`, `${pluginId}-${scope}`);
}

/**
 * Deterministic entry order for one plugin ID regardless of the readdir order
 * the entries arrived in: highest-precedence scope first, so a scope-less
 * `getInstalledPlugin` resolves the same entry on every platform.
 */
function sortEntriesByScopePrecedence(
  entries: InstalledPluginEntry[]
): InstalledPluginEntry[] {
  return [...entries].sort(
    (a, b) =>
      (PLUGIN_SCOPE_PRECEDENCE_RANK.get(a.scope) ?? Number.MAX_SAFE_INTEGER) -
      (PLUGIN_SCOPE_PRECEDENCE_RANK.get(b.scope) ?? Number.MAX_SAFE_INTEGER)
  );
}

/**
 * Whether anything occupies `filePath`. A path that cannot be stat-ed for any
 * reason other than absence counts as occupied, because a destination we
 * cannot inspect is not one we can safely rename onto. `lstat` keeps a dangling
 * symlink occupied rather than reporting the ENOENT of whatever it points at.
 */
function isPathOccupied(filePath: string): Promise<boolean> {
  return fs.promises.lstat(filePath).then(
    () => true,
    (err: unknown) => !(isErrnoException(err) && err.code === 'ENOENT')
  );
}

/**
 * Moves an undecodable legacy registry aside so its bytes survive migration.
 * The timestamp-plus-random name is unique by construction; the occupancy
 * check stays because POSIX `rename` silently replaces its destination, and a
 * side-car is the only copy of what an earlier corruption held.
 */
async function preserveUnreadableRegistry(
  kind: RegistryKind,
  filePath: string,
  options: PluginOperationOptions
): Promise<void> {
  const uniqueSuffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const sidecarPath = `${filePath}${UNREADABLE_REGISTRY_SUFFIX}.${uniqueSuffix}`;

  if (await isPathOccupied(sidecarPath)) {
    throw new MetaError(
      'Cannot preserve an unreadable plugin registry: the side-car path is occupied',
      { type: kind }
    );
  }

  await options.authorization?.prepare();
  options.signal?.throwIfAborted();
  options.authorization?.assertCurrent();
  if (options.authorization) fs.renameSync(filePath, sidecarPath);
  else await fs.promises.rename(filePath, sidecarPath);
}

export class PluginRegistry {
  private basePath: string;

  private scope: SettingsLevel;

  constructor(scope: SettingsLevel, basePath: string) {
    this.scope = scope;
    this.basePath = basePath;
  }

  getScope(): SettingsLevel {
    return this.scope;
  }

  getPluginsBasePath(): string {
    return path.join(this.basePath, PLUGINS_DIR);
  }

  getMarketplacesPath(): string {
    return path.join(this.getPluginsBasePath(), MARKETPLACES_DIR);
  }

  getKnownMarketplacesPath(): string {
    return path.join(this.getPluginsBasePath(), KNOWN_MARKETPLACES_FILE);
  }

  getKnownMarketplacesDirPath(): string {
    return path.join(this.getPluginsBasePath(), KNOWN_MARKETPLACES_DIR);
  }

  /**
   * The one table of registry storage locations. Loads resolve their paths
   * here and `syncInputPaths` publishes the same table, so a location cannot
   * be read by a load without also being observable; the `Record` keeps the
   * table exhaustive over every registry kind.
   */
  private storage(): Record<RegistryKind, RegistryStorage> {
    return {
      'known-marketplaces': {
        file: this.getKnownMarketplacesPath(),
        entryDir: this.getKnownMarketplacesDirPath(),
      },
      'installed-plugins': {
        file: this.getInstalledPluginsPath(),
        entryDir: this.getInstalledPluginsDirPath(),
      },
    };
  }

  /**
   * Every path `loadKnownMarketplaces` and `loadInstalledPlugins` read, for a
   * caller that must notice when a load could return something different
   * without performing one. `files` are whole documents; `entryDirs` hold one
   * file per entry, so their listing and each listed file are both inputs.
   */
  syncInputPaths(): { files: string[]; entryDirs: string[] } {
    const storages = Object.values(this.storage());
    return {
      files: storages.map(({ file }) => file),
      entryDirs: storages.map(({ entryDir }) => entryDir),
    };
  }

  /**
   * Reads and decodes one legacy whole-document registry file. `mustPreserve`
   * reports whether the returned registry omits anything the file still
   * holds. `shouldRethrowReadErrors` propagates any read failure other than
   * ENOENT, because a file that was never read was never decoded.
   */
  private async read<T>(
    file: LegacyRegistryFile<T>,
    options?: { shouldRethrowReadErrors?: boolean }
  ): Promise<{ registry: T; mustPreserve: boolean }> {
    let content: string;
    try {
      content = await fs.promises.readFile(file.path, 'utf-8');
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return { registry: file.empty(), mustPreserve: false };
      }
      if (options?.shouldRethrowReadErrors) {
        throw err;
      }
      // Not the error itself: a failed read names the registry path in its
      // message and stack, and that path is inside a user's directories.
      logWarn('Failed to read plugin registry', {
        type: file.kind,
        code: getErrorCode(err) ?? 'read-failed',
      });
      return { registry: file.empty(), mustPreserve: true };
    }

    let value: unknown;
    try {
      // A UTF-8 BOM is legal in a text file and illegal in JSON, so an editor
      // that adds one leaves a registry every reader rejects. Dropping it
      // recovers the entries instead of side-caring them over three bytes.
      value = JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch (err) {
      // Not the error itself: a parse failure quotes the bytes it stopped on,
      // which here are marketplace and plugin names the user chose.
      logWarn('Failed to parse plugin registry', {
        type: file.kind,
        code: getErrorCode(err) ?? 'invalid-json',
      });
      return { registry: file.empty(), mustPreserve: true };
    }

    const decoded = file.decode(value);
    return { registry: decoded.registry, mustPreserve: decoded.isIncomplete };
  }

  /**
   * Reads every entry file in a registry directory. A file that fails to
   * read, parse, or validate costs that entry alone, and the next write of
   * its key replaces it.
   */
  private async readEntryDir<S extends z.ZodTypeAny>(
    kind: RegistryKind,
    schema: S
  ): Promise<Array<z.output<S>>> {
    const dirPath = this.storage()[kind].entryDir;
    let names: string[];
    try {
      names = await fs.promises.readdir(dirPath);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      logWarn('Failed to read a plugin registry entry directory', {
        type: kind,
        code: getErrorCode(err) ?? 'readdir-failed',
      });
      return [];
    }

    const results: Array<z.output<S>> = [];
    // Sorted so merge results do not depend on platform readdir order.
    for (const name of names.sort()) {
      if (!name.endsWith(ENTRY_FILE_SUFFIX)) {
        continue;
      }

      let content: string;
      try {
        content = await fs.promises.readFile(path.join(dirPath, name), 'utf-8');
      } catch (err) {
        // A file readdir saw can vanish before the read when another process
        // removes the entry; absence is not corruption.
        if (isErrnoException(err) && err.code === 'ENOENT') {
          continue;
        }
        // Not the error itself: it names a path inside a user's directories.
        logWarn('Failed to read a plugin registry entry file', {
          type: kind,
          code: getErrorCode(err) ?? 'read-failed',
        });
        continue;
      }

      let value: unknown;
      try {
        value = JSON.parse(content.replace(/^\uFEFF/, ''));
      } catch (err) {
        // Not the error itself: a parse failure quotes user-chosen names.
        logWarn('Failed to parse a plugin registry entry file', {
          type: kind,
          code: getErrorCode(err) ?? 'invalid-json',
        });
        continue;
      }

      const validated = schema.safeParse(value);
      if (!validated.success) {
        logWarn('Dropped an invalid plugin registry entry file', {
          type: kind,
        });
        continue;
      }
      results.push(validated.data);
    }

    return results;
  }

  private async writeEntryFile(
    dirPath: string,
    fileName: string,
    payload: unknown,
    options: PluginOperationOptions = {}
  ): Promise<void> {
    await fs.promises.mkdir(dirPath, { recursive: true });
    await options.authorization?.prepare();
    const content = JSON.stringify(payload, null, 2);
    options.signal?.throwIfAborted();
    options.authorization?.assertCurrent();
    if (options.authorization)
      writeFileAtomicSync(path.join(dirPath, fileName), content);
    else await writeFileAtomic(path.join(dirPath, fileName), content);
  }

  private async removeEntryFile(
    dirPath: string,
    fileName: string
  ): Promise<boolean> {
    try {
      await fs.promises.unlink(path.join(dirPath, fileName));
      return true;
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }

  /**
   * Moves a fully-migrated legacy registry out of the read path. The prior
   * snapshot at the destination is superseded forensic data, and Windows
   * cannot rename onto an existing file, so it is removed first.
   */
  private async retireLegacyRegistryFile(
    filePath: string,
    options: PluginOperationOptions
  ): Promise<void> {
    const migratedPath = `${filePath}${MIGRATED_REGISTRY_SUFFIX}`;
    await options.authorization?.prepare();
    options.signal?.throwIfAborted();
    options.authorization?.assertCurrent();
    if (options.authorization) {
      fs.rmSync(migratedPath, { force: true });
      fs.renameSync(filePath, migratedPath);
      return;
    }
    await fs.promises.rm(migratedPath, { force: true });
    await fs.promises.rename(filePath, migratedPath);
  }

  /**
   * Migrates a legacy registry file into per-entry files on mutation, never
   * on load. Idempotent: a legacy file an older client recreates merges back
   * in, existing entry files winning. A complete decode retires to
   * `.migrated`; anything less side-cars as `.unreadable` so the bytes
   * survive.
   */
  private async migrateLegacyRegistry<T>(
    legacy: LegacyRegistryFile<T>,
    materialize: (registry: T) => Promise<number>,
    options: PluginOperationOptions
  ): Promise<void> {
    if (!(await isPathOccupied(legacy.path))) {
      return;
    }

    // A transient read failure rethrows and fails the mutation closed; only
    // a file that was read yet cannot be fully decoded earns a side-car.
    const { registry, mustPreserve } = await this.read(legacy, {
      shouldRethrowReadErrors: true,
    });
    const migratedCount = await materialize(registry);

    if (mustPreserve) {
      await preserveUnreadableRegistry(legacy.kind, legacy.path, options);
      logWarn(
        'Moved an unreadable legacy plugin registry aside during migration',
        { type: legacy.kind }
      );
    } else {
      await this.retireLegacyRegistryFile(legacy.path, options);
    }

    logInfo('Migrated a legacy plugin registry to per-entry files', {
      type: legacy.kind,
      count: migratedCount,
    });
  }

  private knownMarketplacesFile(): LegacyRegistryFile<KnownMarketplacesRegistry> {
    return {
      kind: 'known-marketplaces',
      path: this.storage()['known-marketplaces'].file,
      empty: () => emptyNullPrototypeRecord<MarketplaceEntry>(),
      decode: (value) => this.decodeKnownMarketplaces(value),
    };
  }

  /**
   * Merged view of the per-entry directory over the legacy file, with the
   * directory winning per key. The legacy file keeps serving reads until a
   * mutation migrates it, so a load never writes anything.
   */
  async loadKnownMarketplaces(): Promise<KnownMarketplacesRegistry> {
    const { registry } = await this.read(this.knownMarketplacesFile());
    const entryFiles = await this.readEntryDir(
      'known-marketplaces',
      MarketplaceEntryFileSchema
    );
    for (const file of entryFiles) {
      registry[file.name] = file.entry;
    }
    return registry;
  }

  private decodeKnownMarketplaces(
    parsed: unknown
  ): Decoded<KnownMarketplacesRegistry> {
    if (!isRecord(parsed)) {
      return {
        registry: emptyNullPrototypeRecord<MarketplaceEntry>(),
        isIncomplete: true,
      };
    }
    const envelope = parsed;

    // Validate per marketplace: migration persists this result, so one bad
    // entry must not discard the valid registrations beside it. The
    // null-prototype object keeps a reserved name like `__proto__` an own
    // property; `z.record` output cannot hold one.
    const registry = emptyNullPrototypeRecord<MarketplaceEntry>();
    let droppedCount = 0;
    for (const [name, entry] of Object.entries(envelope)) {
      // An empty name cannot name an entry file; drop it as invalid so the
      // incomplete decode side-cars the legacy file and its bytes survive.
      const validated =
        name.length > 0 ? MarketplaceEntrySchema.safeParse(entry) : null;
      if (validated?.success) {
        registry[name] = validated.data;
      } else {
        droppedCount += 1;
      }
    }

    if (droppedCount > 0) {
      logWarn('Dropped invalid known marketplace entries', {
        count: droppedCount,
      });
    }

    return { registry, isIncomplete: droppedCount > 0 };
  }

  private async migrateLegacyKnownMarketplaces(
    options: PluginOperationOptions = {}
  ): Promise<void> {
    await this.migrateLegacyRegistry(
      this.knownMarketplacesFile(),
      async (registry) => {
        let written = 0;
        for (const [name, entry] of Object.entries(registry)) {
          const fileName = marketplaceEntryFileName(name);
          const filePath = path.join(
            this.getKnownMarketplacesDirPath(),
            fileName
          );
          if (await isPathOccupied(filePath)) {
            continue;
          }
          await this.writeEntryFile(
            this.getKnownMarketplacesDirPath(),
            fileName,
            {
              name,
              entry,
            },
            options
          );
          written += 1;
        }
        return written;
      },
      options
    );
  }

  /**
   * The lock path stays derived from the legacy file name so old and new
   * clients contend on the same lock while both versions run on one machine.
   */
  private async withKnownMarketplacesLock<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    return withFileLock(`${this.getKnownMarketplacesPath()}.lock`, operation, {
      waitMs: INSTALLED_PLUGINS_LOCK_WAIT_MS,
      staleMs: INSTALLED_PLUGINS_LOCK_STALE_MS,
      pollMs: 25,
      signal,
    });
  }

  /**
   * Serializes marketplace mutations across processes. Anything that deletes
   * or replaces a shared clone or cache directory, or publishes a record
   * naming one, holds this lock from its read of the registry to its write.
   * The whole clone-publish-write `operation` runs inside one hold so crash
   * recovery sees a consistent state.
   */
  async withMarketplaceMutationLock<T>(
    _marketplaceName: string,
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    return withFileLock(
      path.join(
        this.getPluginsBasePath(),
        '.locks',
        'marketplace-mutations.lock'
      ),
      operation,
      {
        waitMs: MARKETPLACE_LOCK_WAIT_MS,
        staleMs: MARKETPLACE_LOCK_STALE_MS,
        pollMs: 50,
        signal,
      }
    );
  }

  async addMarketplace(
    name: string,
    entry: MarketplaceEntry,
    options: PluginOperationOptions = {}
  ): Promise<void> {
    await this.withKnownMarketplacesLock(async () => {
      await options.authorization?.prepare();
      options.signal?.throwIfAborted();
      options.authorization?.assertCurrent();
      await this.migrateLegacyKnownMarketplaces(options);
      // A write's scope equals the mutation's scope: one entry, one file. A
      // reserved name such as `__proto__` is data inside the envelope, never
      // an object key on a prototype-bearing object.
      await this.writeEntryFile(
        this.getKnownMarketplacesDirPath(),
        marketplaceEntryFileName(name),
        { name, entry },
        options
      );
    }, options.signal);
  }

  async removeMarketplace(name: string): Promise<boolean> {
    return this.withKnownMarketplacesLock(async () => {
      await this.migrateLegacyKnownMarketplaces();
      return this.removeEntryFile(
        this.getKnownMarketplacesDirPath(),
        marketplaceEntryFileName(name)
      );
    });
  }

  async getMarketplace(name: string): Promise<MarketplaceEntry | null> {
    const registration = await this.getMarketplaceRegistration(name);
    return registration?.entry ?? null;
  }

  /**
   * Looks up a marketplace by any equivalent name and returns the persisted
   * registry key alongside its entry. Callers that derive plugin IDs, cache
   * paths, or provenance records must use the returned `name` rather than the
   * alias they passed, so equivalent spellings resolve to one identity; use
   * `getMarketplace` when only the entry matters.
   */
  async getMarketplaceRegistration(
    name: string
  ): Promise<{ name: string; entry: MarketplaceEntry } | null> {
    const registry = await this.loadKnownMarketplaces();
    const exactEntry = Object.prototype.hasOwnProperty.call(registry, name)
      ? registry[name]
      : undefined;
    if (exactEntry !== undefined) return { name, entry: exactEntry };
    const match = Object.entries(registry).find(([registeredName]) =>
      areMarketplaceNamesEquivalent(registeredName, name)
    );
    return match ? { name: match[0], entry: match[1] } : null;
  }

  async listMarketplaces(): Promise<
    Array<{ name: string; entry: MarketplaceEntry }>
  > {
    const registry = await this.loadKnownMarketplaces();
    return Object.entries(registry).map(([name, entry]) => ({ name, entry }));
  }

  async marketplaceExists(name: string): Promise<boolean> {
    return (await this.getMarketplaceRegistration(name)) !== null;
  }

  /**
   * The install error for an unregistered marketplace name. Pinned sources
   * register under `name@pin`, which a lookup by the bare name misses, so the
   * error suggests the plugin ID on each such registration.
   */
  async getMarketplaceNotFoundError(
    marketplaceName: string,
    pluginName: string
  ): Promise<string> {
    const registry = await this.loadKnownMarketplaces();
    const pinnedNames = Object.keys(registry)
      .filter((registeredName) => {
        const atIndex = registeredName.indexOf('@', 1);
        return (
          atIndex !== -1 &&
          areMarketplaceNamesEquivalent(
            registeredName.slice(0, atIndex),
            marketplaceName
          )
        );
      })
      .sort();
    const notFound = `Marketplace "${marketplaceName}" not found.`;
    if (pinnedNames.length === 0) {
      return `${notFound} Add the marketplace first.`;
    }
    const suggestions = pinnedNames
      .map((name) => `"${formatPluginId(pluginName, name)}"`)
      .join(', ');
    return pinnedNames.length === 1
      ? `${notFound} Did you mean ${suggestions}?`
      : `${notFound} Did you mean one of ${suggestions}?`;
  }

  // ===========================================================================
  // Installed Plugins Registry
  // ===========================================================================

  getInstalledPluginsPath(): string {
    return path.join(this.getPluginsBasePath(), INSTALLED_PLUGINS_FILE);
  }

  getInstalledPluginsDirPath(): string {
    return path.join(this.getPluginsBasePath(), INSTALLED_PLUGINS_DIR);
  }

  getPluginsCachePath(): string {
    return path.join(this.getPluginsBasePath(), CACHE_DIR);
  }

  /**
   * A plugin's persistent data directory, kept across updates. It is created
   * on first use; see ensurePluginDataDir.
   */
  getPluginDataPath(pluginId: string): string {
    return path.join(
      this.getPluginsBasePath(),
      DATA_DIR,
      slotName(pluginId, pluginId)
    );
  }

  /**
   * The lock path stays derived from the legacy file name so old and new
   * clients contend on the same lock while both versions run on one machine.
   */
  private async withInstalledPluginsLock<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    return withFileLock(`${this.getInstalledPluginsPath()}.lock`, operation, {
      waitMs: INSTALLED_PLUGINS_LOCK_WAIT_MS,
      staleMs: INSTALLED_PLUGINS_LOCK_STALE_MS,
      pollMs: 25,
      signal,
    });
  }

  private installedPluginsFile(): LegacyRegistryFile<InstalledPluginsRegistry> {
    return {
      kind: 'installed-plugins',
      path: this.storage()['installed-plugins'].file,
      empty: emptyInstalledPluginsRegistry,
      decode: (value) => this.decodeInstalledPlugins(value),
    };
  }

  /**
   * Merged view of the per-entry directory over the legacy file, with the
   * directory winning per (pluginId, scope). The legacy file keeps serving
   * reads until a mutation migrates it, so a load never writes anything.
   */
  async loadInstalledPlugins(): Promise<InstalledPluginsRegistry> {
    const { registry } = await this.read(this.installedPluginsFile());
    const entryFiles = await this.readEntryDir(
      'installed-plugins',
      InstalledPluginEntryFileSchema
    );
    // Merged into a null-prototype map: a plugin ID such as `__proto__` from
    // an entry file must land as an own key, and the schema-validated legacy
    // object this merges over carries a prototype.
    const plugins = emptyNullPrototypeRecord<InstalledPluginEntry[]>();
    for (const [pluginId, entries] of Object.entries(registry.plugins)) {
      plugins[pluginId] = entries;
    }
    for (const file of entryFiles) {
      const entries = plugins[file.pluginId] ?? [];
      plugins[file.pluginId] = [
        ...entries.filter((e) => e.scope !== file.entry.scope),
        file.entry,
      ];
    }
    for (const [pluginId, entries] of Object.entries(plugins)) {
      plugins[pluginId] = sortEntriesByScopePrecedence(entries);
    }
    return { schemaVersion: registry.schemaVersion, plugins };
  }

  private decodeInstalledPlugins(
    parsed: unknown
  ): Decoded<InstalledPluginsRegistry> {
    const validated = InstalledPluginsRegistrySchema.safeParse(parsed);
    if (
      validated.success &&
      Object.keys(validated.data.plugins).every((id) => id.length > 0)
    ) {
      return { registry: validated.data, isIncomplete: false };
    }
    // Recovery also handles an otherwise-valid file holding an empty plugin
    // ID, which no entry file can represent: it drops that entry and reports
    // the decode incomplete.
    return this.recoverInstalledPluginsRegistry(parsed);
  }

  private recoverInstalledPluginsRegistry(
    parsed: unknown
  ): Decoded<InstalledPluginsRegistry> {
    const envelope = InstalledPluginsEnvelopeSchema.safeParse(parsed);
    if (!envelope.success) {
      return {
        registry: emptyInstalledPluginsRegistry(),
        isIncomplete: true,
      };
    }

    const recovered: InstalledPluginsRegistry = {
      schemaVersion: envelope.data.schemaVersion,
      plugins: emptyNullPrototypeRecord<InstalledPluginEntry[]>(),
    };

    let droppedCount = 0;
    for (const [pluginId, entries] of Object.entries(envelope.data.plugins)) {
      // An empty ID cannot name an entry file, so it is invalid data; the
      // incomplete decode side-cars the legacy file and its bytes survive.
      if (pluginId.length === 0 || !Array.isArray(entries)) {
        droppedCount += 1;
        continue;
      }

      // Recover at entry granularity: keep every valid entry and drop only the
      // corrupt ones, so a single bad entry can't discard valid installs for
      // the same plugin id.
      const validEntries: InstalledPluginEntry[] = [];
      for (const entry of entries) {
        const validated = InstalledPluginEntrySchema.safeParse(entry);
        if (validated.success) {
          validEntries.push(validated.data);
        } else {
          droppedCount += 1;
        }
      }

      if (validEntries.length > 0) {
        recovered.plugins[pluginId] = validEntries;
      }
    }

    if (droppedCount > 0) {
      logWarn('Dropped invalid installed plugin entries', {
        count: droppedCount,
      });
    }

    return { registry: recovered, isIncomplete: droppedCount > 0 };
  }

  private async migrateLegacyInstalledPlugins(
    options: PluginOperationOptions = {}
  ): Promise<void> {
    await this.migrateLegacyRegistry(
      this.installedPluginsFile(),
      async (registry) => {
        let written = 0;
        for (const [pluginId, entries] of Object.entries(registry.plugins)) {
          for (const entry of entries) {
            const fileName = installedPluginEntryFileName(
              pluginId,
              entry.scope
            );
            const filePath = path.join(
              this.getInstalledPluginsDirPath(),
              fileName
            );
            if (await isPathOccupied(filePath)) {
              continue;
            }
            await this.writeEntryFile(
              this.getInstalledPluginsDirPath(),
              fileName,
              {
                schemaVersion: INSTALLED_PLUGINS_SCHEMA_VERSION,
                pluginId,
                entry,
              },
              options
            );
            written += 1;
          }
        }
        return written;
      },
      options
    );
  }

  async addInstalledPlugin(
    pluginId: string,
    entry: InstalledPluginEntry,
    options: PluginOperationOptions = {}
  ): Promise<void> {
    await this.updateInstalledPlugin(
      pluginId,
      entry.scope,
      () => entry,
      options
    );
  }

  /** Serialize an owner-provided transition against the current entry. Storage applies no access policy. */
  async updateInstalledPlugin(
    pluginId: string,
    scope: SettingsLevel,
    update: (
      previous: InstalledPluginEntry | undefined
    ) => InstalledPluginEntry,
    options: PluginOperationOptions = {}
  ): Promise<InstalledPluginEntry> {
    return await this.withInstalledPluginsLock(async () => {
      await options.authorization?.prepare();
      options.signal?.throwIfAborted();
      options.authorization?.assertCurrent();
      await this.migrateLegacyInstalledPlugins(options);
      const entry = update(
        (await this.getInstalledPlugin(pluginId, scope)) ?? undefined
      );
      if (entry.scope !== scope)
        throw new MetaError('Plugin update cannot change scope');
      // One entry per (pluginId, scope): a reinstall replaces the entry file
      // for its scope and cannot touch any other entry.
      await this.writeEntryFile(
        this.getInstalledPluginsDirPath(),
        installedPluginEntryFileName(pluginId, entry.scope),
        {
          schemaVersion: INSTALLED_PLUGINS_SCHEMA_VERSION,
          pluginId,
          entry,
        },
        options
      );
      return entry;
    }, options.signal);
  }

  async removeInstalledPlugin(
    pluginId: string,
    scope: SettingsLevel
  ): Promise<boolean> {
    return this.withInstalledPluginsLock(async () => {
      await this.migrateLegacyInstalledPlugins();
      return this.removeEntryFile(
        this.getInstalledPluginsDirPath(),
        installedPluginEntryFileName(pluginId, scope)
      );
    });
  }

  async getInstalledPlugin(
    pluginId: string,
    scope?: SettingsLevel
  ): Promise<InstalledPluginEntry | null> {
    const registry = await this.loadInstalledPlugins();
    const entries = registry.plugins[pluginId];

    if (!entries || entries.length === 0) {
      return null;
    }

    if (scope) {
      return entries.find((e) => e.scope === scope) ?? null;
    }

    // No scope requested: the highest-precedence entry represents the plugin.
    return entries[0] ?? null;
  }

  async listInstalledPlugins(): Promise<
    Array<{ id: string; entry: InstalledPluginEntry }>
  > {
    const registry = await this.loadInstalledPlugins();
    const result: Array<{ id: string; entry: InstalledPluginEntry }> = [];

    for (const [id, entries] of Object.entries(registry.plugins)) {
      for (const entry of entries) {
        if (entry.scope === this.scope) {
          result.push({ id, entry });
        }
      }
    }

    return result;
  }

  async pluginExists(
    pluginId: string,
    scope?: SettingsLevel
  ): Promise<boolean> {
    const entry = await this.getInstalledPlugin(pluginId, scope);
    return entry !== null;
  }
}
