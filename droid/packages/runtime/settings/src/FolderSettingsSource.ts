import { EventEmitter } from 'events';
import * as fs from 'fs';
import path from 'path';

import { MetaError } from '@factory/logging/errors';
import { assertAuthoredSettings } from '@factory/utils/settings';

import { CROSS_FILE_HOOK_WRITE_UNSUPPORTED_REASON } from './constants';
import { SettingsHookFileKind } from './enums';
import { FactorySettingsFolder } from './FactorySettingsFolder';
import {
  fileIdentity,
  trackFileWatcher,
  untrackFileWatcher,
} from './fileWatchers';

import type {
  HookPreferences,
  HooksFileRead,
  LoadedSettingsFolder,
  RawAuthoredSettingsPatch,
  RawSettingsMutationOptions,
  RawSettingsMutationResult,
  SettingsFolder,
  SettingsFolderFactory,
  SettingsJsonRead,
} from './types';
import type { AuthoredSettings, Settings } from '@factory/common/settings';

function directoryExistsSync(dirPath: string): boolean {
  try {
    const stats = fs.statSync(dirPath);
    return stats.isDirectory();
    // eslint-disable-next-line factory/require-catch-handling
  } catch (_err) {
    return false;
  }
}

/**
 * A settings folder shared by every source that reads the same path through
 * the same factory. Starting a folder's watcher walks and registers its
 * directory tree, so the watcher runs once for the process, from the first
 * subscriber until the last one leaves, and each change fans out to the
 * subscribers present at that moment.
 */
interface SharedSettingsFolder {
  readonly folderPath: string;
  readonly folder: SettingsFolder;
  readonly subscribers: Set<() => void>;
  /** Stops the folder's watcher for every subscriber at once. */
  readonly watcher: { close(): void };
  /** The root's `fileIdentity` when the watcher last started. */
  identity: string;
  users: number;
}

const sharedFolders = new WeakMap<
  SettingsFolderFactory,
  Map<string, SharedSettingsFolder>
>();

function getSharedFolder(
  factory: SettingsFolderFactory,
  folderPath: string
): SharedSettingsFolder {
  let byPath = sharedFolders.get(factory);
  if (!byPath) {
    byPath = new Map();
    sharedFolders.set(factory, byPath);
  }
  const key = path.resolve(folderPath);
  let shared = byPath.get(key);
  if (!shared) {
    const subscribers = new Set<() => void>();
    const folder = factory(folderPath, false);
    folder.on('change', () => {
      for (const onChange of subscribers) onChange();
    });
    const watcher = {
      close: (): void => {
        subscribers.clear();
        folder.stopWatching();
      },
    };
    shared = {
      folderPath: key,
      folder,
      subscribers,
      watcher,
      identity: '',
      users: 0,
    };
    byPath.set(key, shared);
  }
  shared.users += 1;
  return shared;
}

function subscribeToSharedFolder(
  shared: SharedSettingsFolder,
  onChange: () => void
): void {
  if (shared.subscribers.has(onChange)) return;
  shared.subscribers.add(onChange);
  if (shared.subscribers.size === 1 && trackFileWatcher(shared.watcher)) {
    shared.identity = fileIdentity(shared.folderPath);
    shared.folder.startWatching();
  }
}

function unsubscribeFromSharedFolder(
  { folder, subscribers, watcher }: SharedSettingsFolder,
  onChange: () => void
): void {
  if (!subscribers.delete(onChange)) return;
  if (subscribers.size > 0) return;
  untrackFileWatcher(watcher);
  folder.stopWatching();
}

// A module-level factory (not a per-call closure) so every source built with
// the default shares one folder per path.
const createFactorySettingsFolder: SettingsFolderFactory = (folderPath) =>
  new FactorySettingsFolder(folderPath);

export class FolderSettingsSource extends EventEmitter {
  private readonly folderPath: string;

  private folder: SharedSettingsFolder | null = null;

  private folderFactory: SettingsFolderFactory;

  private cache: LoadedSettingsFolder | null = null;

  private cacheEpoch = 0;

  private watchingEnabled = false;

  private readonly onFolderChange = (): void => {
    this.invalidate();
    this.emit('change');
  };

  constructor(
    folderPath: string,
    watch = false,
    folderFactory: SettingsFolderFactory = createFactorySettingsFolder
  ) {
    super();
    this.folderPath = folderPath;
    this.watchingEnabled = watch;
    this.folderFactory = folderFactory;
  }

  getFolderPath(): string {
    return this.folderPath;
  }

  async load(): Promise<Settings> {
    return (await this.loadWithLayers()).effective;
  }

  async loadWithLayers(): Promise<LoadedSettingsFolder> {
    if (this.cache) return this.cache;

    if (!directoryExistsSync(this.folderPath)) {
      // A watching folder reports its own creation.
      if (this.watchingEnabled) this.ensureFolder();
      this.cache = { effective: {}, layers: [], hookFiles: [] };
      return this.cache;
    }

    const folder = this.ensureFolder();
    const epoch = this.cacheEpoch;
    let loaded: LoadedSettingsFolder;
    if (folder.loadWithLayers) {
      loaded = await folder.loadWithLayers();
    } else {
      const effective = await folder.load();
      const filePath = path.join(this.folderPath, 'settings.json');
      loaded = {
        effective,
        layers: [{ kind: 'settings', filePath, settings: effective }],
        hookFiles: effective.hooks
          ? [
              {
                kind: SettingsHookFileKind.Settings,
                filePath,
                hooks: effective.hooks,
                shadowed: {},
              },
            ]
          : [],
      };
    }
    if (epoch === this.cacheEpoch) {
      this.cache = loaded;
    }
    return loaded;
  }

  async persist(data: AuthoredSettings): Promise<void> {
    assertAuthoredSettings(data);
    const folder = this.ensureFolder();
    await folder.persist(data);
  }

  async persistUnderSettingsLock(
    data: AuthoredSettings,
    hooksFile: HooksFileRead,
    localPreferences?: HookPreferences
  ): Promise<void> {
    assertAuthoredSettings(data);
    const folder = this.ensureFolder();
    if (folder.persistUnderSettingsLock) {
      await folder.persistUnderSettingsLock(data, hooksFile, localPreferences);
    } else if (localPreferences) {
      throw new MetaError(
        'This settings folder cannot write across its settings files',
        {
          path: this.folderPath,
          reason: CROSS_FILE_HOOK_WRITE_UNSUPPORTED_REASON,
        }
      );
    } else {
      await folder.persist(data);
    }
  }

  async readSettingsJsonRaw(): Promise<Record<string, unknown>> {
    return this.ensureFolder().readSettingsJsonRaw();
  }

  async readSettingsJson(): Promise<SettingsJsonRead | undefined> {
    return await this.ensureFolder().readSettingsJson();
  }

  async readHooksFile(): Promise<HooksFileRead> {
    return await this.ensureFolder().readHooksFile();
  }

  async patchSettingsJsonRaw(
    patch: RawAuthoredSettingsPatch,
    options?: RawSettingsMutationOptions
  ): Promise<RawSettingsMutationResult> {
    assertAuthoredSettings(patch);
    return await this.patchAndInvalidate(() =>
      this.ensureFolder().patchSettingsJsonRaw(patch, options)
    );
  }

  async patchSettingsJsonRawUnderSettingsLock(
    patch: RawAuthoredSettingsPatch,
    options?: RawSettingsMutationOptions
  ): Promise<RawSettingsMutationResult> {
    assertAuthoredSettings(patch);
    return await this.patchAndInvalidate(() => {
      const folder = this.ensureFolder();
      return (
        folder.patchSettingsJsonRawUnderSettingsLock?.(patch, options) ??
        folder.patchSettingsJsonRaw(patch, options)
      );
    });
  }

  /**
   * Runs a raw settings write and drops the cached snapshot when the write
   * committed, so every writer shares one invalidate rule.
   */
  private async patchAndInvalidate(
    write: () => Promise<RawSettingsMutationResult>
  ): Promise<RawSettingsMutationResult> {
    const result = await write();
    if (result.kind === 'committed') {
      this.invalidate();
    }
    return result;
  }

  startWatching(): void {
    this.watchingEnabled = true;
    if (this.folder) subscribeToSharedFolder(this.folder, this.onFolderChange);
    else this.ensureFolder();
  }

  stopWatching(): void {
    this.watchingEnabled = false;
    if (this.folder) {
      unsubscribeFromSharedFolder(this.folder, this.onFolderChange);
    }
  }

  invalidate(): void {
    this.cache = null;
    this.cacheEpoch += 1;
  }

  /**
   * Restarts the shared watcher, and notifies its subscribers, when the root
   * is no longer the directory the watcher started on. An ancestor renamed
   * away takes the watched directories with it and leaves nothing to report
   * a replacement created at the old path.
   */
  rewatchIfReplaced(): void {
    const shared = this.folder;
    if (!shared || shared.subscribers.size === 0) return;
    const identity = fileIdentity(shared.folderPath);
    if (identity === shared.identity) return;
    // Refused, and closed, once the process closed its watchers to exit.
    if (!trackFileWatcher(shared.watcher)) return;
    shared.identity = identity;
    shared.folder.stopWatching();
    shared.folder.startWatching();
    for (const onChange of shared.subscribers) onChange();
  }

  reset(): void {
    this.stopWatching();
    if (this.folder && --this.folder.users === 0) {
      sharedFolders
        .get(this.folderFactory)
        ?.delete(path.resolve(this.folderPath));
    }
    this.folder = null;
    this.cache = null;
    this.cacheEpoch += 1;
  }

  private ensureFolder(): SettingsFolder {
    if (!this.folder) {
      this.folder = getSharedFolder(this.folderFactory, this.folderPath);
      if (this.watchingEnabled) {
        subscribeToSharedFolder(this.folder, this.onFolderChange);
      }
    }
    return this.folder.folder;
  }
}
