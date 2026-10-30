/**
 * FactorySettingsFolder - File I/O for a single .factory folder with optional file watching
 *
 * This class handles loading and persisting settings from/to disk.
 * It does NOT handle merging or hierarchy resolution - that's SettingsManager's job.
 *
 * When watching is enabled, emits 'change' events when relevant settings files are modified.
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';

import { writeFile as writeFileAtomic } from 'atomically';
import chokidar, { FSWatcher } from 'chokidar';
import * as yaml from 'js-yaml';
import {
  applyEdits,
  modify as modifyJsonc,
  parse as parseJsonc,
  parseTree as parseJsoncTree,
  getNodeValue,
  visit as visitJsonc,
  type ParseError,
} from 'jsonc-parser';

import { CONFIG_SYNC_MAX_FILE_BYTES } from '@factory/common/api/config-sync';
import {
  CommandSource,
  type CustomCommand,
  type CustomCommandSettings,
  type CustomDroid,
  type CustomDroidSettings,
  type CustomModelSettings,
  type DroidMetadata,
  type GeneralSettings,
  type HookSettings,
  HookSettingsSchema,
  type McpServerConfig,
  type McpSettings,
  type OutputStyleSettings,
  type Settings,
  type AuthoredSettings,
  type Skill,
  type SkillSettings,
} from '@factory/common/settings';
import {
  DroidLocation,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors';
import { assertAuthoredSettings } from '@factory/utils/settings';

import { readConfigFile, readConfigFileSync } from './config-sync/files';
import {
  HOOKS_FILE_NAME,
  INVALID_SETTINGS_FILE_REASON,
  MCP_FILE_NAME,
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
} from './constants';
import {
  RawSettingsMutationRejection,
  SettingsFileLayerErrorCode,
} from './enums';
import {
  normalizeGeneralSettings,
  parseCustomModelsFromSettings as parseCustomModelsFromGeneralSettings,
  isObjectRecord,
  warnOnUnknownHookEventKeys,
} from './SettingsParsing';
import {
  resolveSettingsFileLockPath,
  writeSettingsFile,
} from './userSettingsFiles';
import { withFileLock } from '../../auth/src';
import { getFactoryHome } from '../../cli/src';
import {
  createFileOutputStyleId,
  directoryExists,
  fileExists,
  findCommandFiles,
  findSkillDirectories,
  loadCommandFile,
  loadDroidFile,
  loadOutputStyleFile,
  loadSkillFile,
} from '../../frontmatter/src';
import {
  isMissingFileError,
  readRegularFileText,
  readRegularFileTextSync,
} from '../../json-store/src';
import {
  INSTALLED_PLUGINS_FILE,
  KNOWN_MARKETPLACES_FILE,
  PLUGIN_SETTINGS_SUBDIRS,
  PLUGINS_DIR,
} from '../../plugins/src/constants';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';

import type { ConfigCommitGuard } from './config-sync/types';
import type {
  RawAuthoredSettingsPatch,
  LoadedSettingsFolder,
  RawSettingsMutationOptions,
  RawSettingsMutationResult,
  SettingsFileLayer,
} from './types';

const DROIDS_DIR_NAME = 'droids';
const OUTPUT_STYLES_DIR_NAME = 'output-styles';
const SKILLS_DIR_NAME = 'skills';
const COMMANDS_DIR_NAME = 'commands';
const LEGACY_HOOKS_DIR_NAME = 'hooks';
const MIGRATED_HOOKS_FILE_NAME = 'hooks.migrated.json';
const SKILL_PROMPT_FILE = 'SKILL.md';

const DEBOUNCE_MS = 300;
const ATOMIC_TEMP_SUFFIX = /\.tmp-\d{10}[0-9a-f]{6}$/;

type GeneralFileLoadResult =
  | { status: 'missing' }
  | { status: 'loaded'; settings: GeneralSettings }
  | {
      status: 'error';
      code: SettingsFileLayerErrorCode;
      message: string;
    };

function stripAtomicTempSuffix(filePath: string): string {
  return filePath.replace(ATOMIC_TEMP_SUFFIX, '');
}

/** A settings file that exists but cannot be used until the user edits it. */
export function isInvalidSettingsFileError(error: unknown): boolean {
  return (
    error instanceof MetaError &&
    error.metadata?.reason === INVALID_SETTINGS_FILE_REASON
  );
}

/**
 * Waits for every write before rejecting with the first failure in array
 * order, not completion order. A caller holding the settings lock releases it
 * on rejection, so no write may still be running then.
 */
async function settleAll(writes: Promise<void>[]): Promise<void> {
  const failure = (await Promise.allSettled(writes)).find(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  );
  if (failure) throw failure.reason;
}

/**
 * FactorySettingsFolder - File I/O operations for .factory folders
 *
 * Instance-based class that can optionally watch for file changes and emit events.
 */
export class FactorySettingsFolder extends EventEmitter {
  private readonly folderPath: string;

  private watcher: FSWatcher | null = null;

  private nativeWatcher: fs.FSWatcher | null = null;

  private debounceTimer: NodeJS.Timeout | null = null;

  private isWatching = false;

  constructor(folderPath: string, watch = false) {
    super();
    this.folderPath = folderPath;
    if (watch) {
      this.startWatching();
    }
  }

  /**
   * Get the folder path this instance manages
   */
  getFolderPath(): string {
    return this.folderPath;
  }

  /**
   * Load all settings from this .factory folder
   */
  async load(): Promise<Settings> {
    return (await this.loadWithLayers()).effective;
  }

  /**
   * Load settings while preserving the local and shared general-settings
   * files as separate policy sources.
   */
  async loadWithLayers(): Promise<LoadedSettingsFolder> {
    const [generalResult, mcp, droids, skills, outputStyles, hooks, commands] =
      await Promise.all([
        this.loadGeneralWithLayers(),
        this.loadMcp(),
        this.loadDroids(),
        this.loadSkills(),
        this.loadOutputStyles(),
        this.loadHooks(),
        this.loadCommands(),
      ]);
    const { general, layers } = generalResult;

    return {
      effective: {
        general,
        mcp,
        droids,
        skills,
        outputStyles,
        hooks,
        commands,
      },
      layers,
    };
  }

  /** Cheap plugin declaration probe using the same shared/local parser as settings loading. */
  static async hasPluginDeclarations(
    folderPath: string,
    allowedFiles: string[]
  ): Promise<boolean> {
    const files = [SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME]
      .map((name) => path.join(folderPath, name))
      .filter((file) => allowedFiles.includes(file));
    const results = await Promise.all(
      files.map((file) => this.loadGeneralFromFile(file))
    );
    // Local settings override shared settings at the general-settings level.
    const general = Object.assign(
      {},
      ...results
        .filter((result) => result.status === 'loaded')
        .map((result) => result.settings)
    );
    return (
      Object.keys(general.enabledPlugins ?? {}).length > 0 ||
      Object.keys(general.extraKnownMarketplaces ?? {}).length > 0
    );
  }

  /**
   * Persist settings to this .factory folder
   * Note: Hooks are written to hooks.json (not settings.json)
   */
  async persist(data: AuthoredSettings): Promise<void> {
    await this.persistInternal(data, false);
  }

  async persistUnderSettingsLock(data: AuthoredSettings): Promise<void> {
    await this.persistInternal(data, true);
  }

  private async persistInternal(
    data: AuthoredSettings,
    settingsLockHeld: boolean
  ): Promise<void> {
    assertAuthoredSettings(data);
    await fs.promises.mkdir(this.folderPath, { recursive: true });

    // Write general settings to settings.json (without hooks)
    if (data.general != null) {
      const write = () =>
        this.patchSettingsJsonRawUnlocked({ ...data.general }, {}, true);
      if (settingsLockHeld) {
        await write();
      } else {
        const filePath = path.join(this.folderPath, SETTINGS_FILE_NAME);
        await withFileLock(resolveSettingsFileLockPath(filePath), write);
      }
    }

    const promises: Promise<void>[] = [];

    // Write hooks to hooks.json
    if (data.hooks != null) {
      promises.push(this.persistHooksJson(data.hooks));
    }

    if (data.mcp != null) {
      promises.push(this.persistMcp(data.mcp));
    }

    if (data.droids != null) {
      promises.push(this.persistDroids(data.droids));
    }

    await settleAll(promises);
  }

  /**
   * Read settings.json and return both its raw text and parsed object.
   * Returns undefined when the file does not exist.
   * Throws when the file exists but contains invalid JSON/JSONC, or is not
   * an object, so callers don't silently treat a malformed file as empty.
   */
  private async readSettingsJsonRawWithContent(): Promise<
    { content: string; parsed: Record<string, unknown> } | undefined
  > {
    const filePath = path.join(this.folderPath, SETTINGS_FILE_NAME);
    let content: string;
    try {
      content = await readRegularFileText(filePath);
    } catch (error) {
      if (isMissingFileError(error, filePath)) {
        return undefined;
      }
      throw error;
    }

    const errors: ParseError[] = [];
    const tree = parseJsoncTree(content, errors);
    // The AST evaluator preserves __proto__ as data. Cloning retains the
    // plain-record shape expected by guarded raw writes.
    const parsed: unknown = tree && structuredClone(getNodeValue(tree));
    if (errors.length > 0) {
      throw new MetaError('settings.json contains invalid JSON/JSONC', {
        path: filePath,
        reason: INVALID_SETTINGS_FILE_REASON,
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new MetaError('settings.json must contain a JSON object', {
        path: filePath,
        reason: INVALID_SETTINGS_FILE_REASON,
      });
    }
    const propertyNames: Set<string>[] = [];
    visitJsonc(content, {
      onObjectBegin: () => {
        propertyNames.push(new Set());
      },
      onObjectProperty: (property) => {
        const names = propertyNames.at(-1)!;
        if (names.has(property)) {
          throw new MetaError('settings.json contains duplicate properties', {
            path: filePath,
            reason: INVALID_SETTINGS_FILE_REASON,
          });
        }
        names.add(property);
      },
      onObjectEnd: () => {
        propertyNames.pop();
      },
    });
    return { content, parsed: parsed as Record<string, unknown> };
  }

  /**
   * Read the raw (unparsed, unnormalized) contents of settings.json.
   * Returns an empty object when the file does not exist.
   * Throws when the file exists but contains invalid JSON/JSONC, or is not
   * an object, so callers don't silently treat a malformed file as empty.
   */
  async readSettingsJsonRaw(): Promise<Record<string, unknown>> {
    return (await this.readSettingsJsonRawWithContent())?.parsed ?? {};
  }

  private readSettingsJsonContentSync(): string | undefined {
    try {
      return readRegularFileTextSync(
        path.join(this.folderPath, SETTINGS_FILE_NAME)
      );
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  /**
   * Shallow-merge the given top-level keys into settings.json via surgical
   * JSONC text edits: untouched keys, comments, and formatting are preserved
   * byte-for-byte, and no parse/serialize round trip occurs, so env var
   * references like `${VAR}` in custom model API keys are never expanded
   * onto disk. A key patched with `undefined` is removed.
   *
   * The file can hold BYOK API keys, so a newly created folder is owner-only
   * (0700); the commit itself is owner-only through `writeSettingsFile`.
   */
  async patchSettingsJsonRaw(
    patch: RawAuthoredSettingsPatch,
    options: RawSettingsMutationOptions = {}
  ): Promise<RawSettingsMutationResult> {
    assertAuthoredSettings(patch);
    const filePath = path.join(this.folderPath, SETTINGS_FILE_NAME);
    return await withFileLock(resolveSettingsFileLockPath(filePath), () =>
      this.patchSettingsJsonRawUnlocked(patch, options)
    );
  }

  async patchSettingsJsonRawUnderSettingsLock(
    patch: RawAuthoredSettingsPatch,
    options: RawSettingsMutationOptions = {}
  ): Promise<RawSettingsMutationResult> {
    return await this.patchSettingsJsonRawUnlocked(patch, options);
  }

  private async patchSettingsJsonRawUnlocked(
    patch: RawAuthoredSettingsPatch,
    options: RawSettingsMutationOptions = {},
    replaceRoot = false
  ): Promise<RawSettingsMutationResult> {
    assertAuthoredSettings(patch);
    const existing = await this.readSettingsJsonRawWithContent();
    if (
      options.expectedRaw &&
      !isDeepStrictEqual(options.expectedRaw, existing?.parsed ?? {})
    ) {
      return {
        kind: 'rejected',
        reason: RawSettingsMutationRejection.SettingsChanged,
      };
    }
    let content = existing?.content ?? '{}';
    const update = (
      jsonPath: string[],
      before: unknown,
      after: unknown
    ): void => {
      if (isDeepStrictEqual(before, after)) return;
      if (isObjectRecord(before) && isObjectRecord(after)) {
        for (const key of new Set([
          ...Object.keys(before),
          ...Object.keys(after),
        ]))
          update(
            [...jsonPath, key],
            Object.hasOwn(before, key) ? before[key] : undefined,
            Object.hasOwn(after, key) ? after[key] : undefined
          );
        return;
      }
      const edits = modifyJsonc(content, jsonPath, after, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      });
      content = applyEdits(content, edits);
    };
    // persist() replaces the authored document; raw patches touch named keys.
    const keys = replaceRoot
      ? new Set([...Object.keys(existing?.parsed ?? {}), ...Object.keys(patch)])
      : Object.keys(patch);
    for (const key of keys)
      update(
        [key],
        existing && Object.hasOwn(existing.parsed, key)
          ? existing.parsed[key]
          : undefined,
        Object.hasOwn(patch, key) ? patch[key] : undefined
      );
    for (const { path: editPath, value } of options.edits ?? []) {
      const edits = modifyJsonc(content, [...editPath], value, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      });
      content = applyEdits(content, edits);
    }

    await fs.promises.mkdir(this.folderPath, {
      recursive: true,
      mode: 0o700,
    });
    if (options.beforeCommit) await options.beforeCommit();
    if (options.commitCheck) {
      const currentContent = this.readSettingsJsonContentSync();
      if (currentContent !== existing?.content) {
        return {
          kind: 'rejected',
          reason: RawSettingsMutationRejection.SettingsChanged,
        };
      }
      const verdict = options.commitCheck();
      if (verdict !== true) {
        return { kind: 'rejected', reason: verdict };
      }
    }
    // A local commit inside writeSettingsFile is synchronous, so no async gap
    // reopens between the guard and the rename; only a sealed child's
    // forwarded commit yields, and its supervisor re-checks the content.
    await writeSettingsFile(
      path.join(this.folderPath, SETTINGS_FILE_NAME),
      content
    );
    return { kind: 'committed' };
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Start watching for changes to settings files.
   *
   * Linux uses a scoped watcher because recursive native watching allocates one
   * inotify watch descriptor per descendant directory. Other platforms retain
   * native recursive watching, which avoids Windows file-handle contention and
   * uses bounded resources on macOS and Windows.
   *
   * When the folder doesn't exist yet, watches the parent directory for its
   * creation and then selects the platform-appropriate watcher.
   */
  startWatching(): void {
    if (this.isWatching) return;
    this.isWatching = true;

    if (!fs.existsSync(this.folderPath)) {
      this.watchForFolderCreation();
      return;
    }

    this.setupDetailedWatchers();
  }

  /**
   * Watch the parent directory for the creation of this .factory folder.
   * Once detected, sets up detailed watchers on the folder contents.
   */
  private watchForFolderCreation(): void {
    const parentDir = path.dirname(this.folderPath);
    const folderName = path.basename(this.folderPath);

    if (!fs.existsSync(parentDir)) {
      logWarn(
        'Cannot watch for .factory folder creation: parent directory does not exist',
        {
          path: parentDir,
        }
      );
      this.isWatching = false;
      return;
    }

    const parentWatcher = chokidar.watch(parentDir, {
      ignoreInitial: true,
      depth: 0,
    });
    this.watcher = parentWatcher;

    const switchToDetailedWatcher = (): void => {
      if (
        !this.isWatching ||
        this.watcher !== parentWatcher ||
        !fs.existsSync(this.folderPath)
      ) {
        return;
      }

      this.watcher = null;
      parentWatcher.close().catch((error) => {
        logWarn('Error closing parent directory watcher', { error });
      });

      this.setupDetailedWatchers();
      this.scheduleChange();
    };

    parentWatcher.on('addDir', (dirPath) => {
      if (path.basename(dirPath) === folderName) {
        switchToDetailedWatcher();
      }
    });

    parentWatcher.on('ready', switchToDetailedWatcher);

    parentWatcher.on('error', (error) => {
      logWarn('Parent directory watcher error', { error });
    });
  }

  /**
   * Use native recursion where it has bounded resource usage. Linux skips the
   * native attempt entirely because Bun can return a partially registered
   * watcher after exhausting inotify descriptors instead of throwing.
   */
  private setupDetailedWatchers(): void {
    if (
      FactorySettingsFolder.shouldUseNativeRecursiveWatcher() &&
      this.tryNativeRecursiveWatcher()
    ) {
      return;
    }

    this.setupScopedWatcher();
  }

  private static shouldUseNativeRecursiveWatcher(
    platform: NodeJS.Platform = process.platform
  ): boolean {
    return platform !== 'linux';
  }

  /** Returns true on success, false when the caller should use scoped watching. */
  private tryNativeRecursiveWatcher(): boolean {
    try {
      const watcher = fs.watch(
        this.folderPath,
        { recursive: true, persistent: true },
        (_eventType, filename) => {
          if (!filename) {
            this.scheduleChange();
            return;
          }
          const relativePath =
            typeof filename === 'string'
              ? filename
              : (filename as Buffer).toString('utf8');
          if (this.isRelevantChange(relativePath)) {
            this.scheduleChange();
            return;
          }
          const topLevel = relativePath.split(path.sep)[0];
          if (
            topLevel &&
            topLevel === relativePath &&
            this.isRelevantRootEntry(topLevel)
          ) {
            this.scheduleChange();
          }
        }
      );
      watcher.on('error', (error) => {
        logWarn('Settings watcher error (native)', { error });
        if (!this.isWatching || this.nativeWatcher !== watcher) return;

        try {
          watcher.close();
        } catch (closeError) {
          logWarn('Error closing failed native settings watcher', {
            error: closeError,
          });
        }
        this.nativeWatcher = null;
        this.setupScopedWatcher();
        this.scheduleChange();
      });
      watcher.unref();
      this.nativeWatcher = watcher;
      return true;
    } catch (error) {
      logWarn(
        'Native recursive fs.watch unavailable, falling back to scoped watcher',
        { cause: error instanceof Error ? error.message : String(error) }
      );
      return false;
    }
  }

  /** Watch only paths that can contribute settings. */
  private setupScopedWatcher(): void {
    const relevantTopLevelDirs = new Set([
      DROIDS_DIR_NAME,
      OUTPUT_STYLES_DIR_NAME,
      SKILLS_DIR_NAME,
      COMMANDS_DIR_NAME,
      LEGACY_HOOKS_DIR_NAME,
      PLUGINS_DIR,
    ]);

    this.watcher = chokidar.watch(this.folderPath, {
      ignoreInitial: true,
      persistent: true,
      atomic: true,
      ignored: (filePath: string, stats?: fs.Stats) => {
        // Let chokidar stat unknown entries before we filter them. A symlink's
        // lstat says nothing about its target, so defer it too: chokidar
        // re-checks it with the followed target's stats before watching.
        if (!stats || stats.isSymbolicLink()) return false;
        const relativePath = path.relative(this.folderPath, filePath);
        if (stats.isDirectory()) {
          // Always allow the root folder itself.
          if (!relativePath) return false;
          const parts = relativePath.split(path.sep);
          const [top = '', subdirectory = ''] = parts;
          if (!relevantTopLevelDirs.has(top)) return true;
          // Droids and output styles load direct Markdown children only. The
          // transitional hooks source is a single hooks/hooks.json file.
          if (
            (top === DROIDS_DIR_NAME || top === OUTPUT_STYLES_DIR_NAME) &&
            parts.length > 1
          ) {
            return true;
          }
          if (top === LEGACY_HOOKS_DIR_NAME) {
            return !this.isLegacyHooksSourceActive() || parts.length > 1;
          }
          // Plugin settings are legacy files or direct children of registry
          // directories. Descending into cache/, marketplaces/, or .staging/
          // can allocate an inotify watch for every directory in a checkout.
          if (top === PLUGINS_DIR && parts.length > 1) {
            if (
              parts.length > 2 ||
              !PLUGIN_SETTINGS_SUBDIRS.has(subdirectory)
            ) {
              return true;
            }
          }
          // Allow full descent under settings roots. File-level filtering
          // handles irrelevant files inside them.
          return false;
        }
        // Files: only relevant settings files pass through.
        return !this.isRelevantChange(relativePath);
      },
    });

    this.watcher.on('all', (event, filePath) => {
      const relativePath = path.relative(this.folderPath, filePath);
      if (this.isRelevantChange(relativePath)) {
        this.scheduleChange();
        return;
      }
      const parts = relativePath.split(path.sep);
      const [topLevel = '', subdirectory = ''] = parts;
      if (
        (event === 'addDir' || event === 'unlinkDir') &&
        ((topLevel === relativePath && this.isRelevantRootEntry(topLevel)) ||
          ((topLevel === SKILLS_DIR_NAME || topLevel === COMMANDS_DIR_NAME) &&
            parts.length > 1) ||
          (topLevel === PLUGINS_DIR &&
            parts.length === 2 &&
            PLUGIN_SETTINGS_SUBDIRS.has(subdirectory)))
      ) {
        this.scheduleChange();
      }
    });

    this.watcher.on('error', (error) => {
      logWarn('Settings watcher error', { error });
    });
  }

  /**
   * Stop watching for file changes
   */
  stopWatching(): void {
    if (!this.isWatching) return;
    this.isWatching = false;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (this.nativeWatcher) {
      try {
        this.nativeWatcher.close();
      } catch (error) {
        logWarn('Error closing native settings watcher', { error });
      }
      this.nativeWatcher = null;
    }

    if (this.watcher) {
      this.watcher.close().catch((error) => {
        logWarn('Error closing settings watcher', { error });
      });
      this.watcher = null;
    }
  }

  /**
   * Check if a file change is relevant to settings (should trigger reload).
   * Always normalizes to forward slashes so Windows-delivered filenames match.
   */
  static isRelevantChange(
    relativePath: string,
    legacyHooksSourceActive = false
  ): boolean {
    const normalized = stripAtomicTempSuffix(
      relativePath.replace(/[\\]/g, '/')
    );

    // Root-level config files
    if (
      [SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME, MCP_FILE_NAME].includes(
        normalized
      )
    ) {
      return true;
    }
    if (normalized === HOOKS_FILE_NAME) {
      return true;
    }
    if (
      legacyHooksSourceActive &&
      normalized === `${LEGACY_HOOKS_DIR_NAME}/${HOOKS_FILE_NAME}`
    ) {
      return true;
    }
    // Droid files: droids/*.md
    if (
      normalized.startsWith(`${DROIDS_DIR_NAME}/`) &&
      !normalized.slice(DROIDS_DIR_NAME.length + 1).includes('/') &&
      normalized.endsWith('.md')
    ) {
      return true;
    }
    // Output style files: output-styles/*.md
    if (
      normalized.startsWith(`${OUTPUT_STYLES_DIR_NAME}/`) &&
      !normalized.slice(OUTPUT_STYLES_DIR_NAME.length + 1).includes('/') &&
      normalized.endsWith('.md')
    ) {
      return true;
    }
    // Skill files: skills/*/SKILL.md
    if (
      normalized.startsWith(`${SKILLS_DIR_NAME}/`) &&
      normalized.endsWith(SKILL_PROMPT_FILE)
    ) {
      return true;
    }
    // Command files: commands/*
    if (normalized.startsWith(`${COMMANDS_DIR_NAME}/`)) {
      return true;
    }
    // Plugin registries: the legacy whole-document files and the per-entry
    // directories that replace them.
    if (
      normalized === `${PLUGINS_DIR}/${INSTALLED_PLUGINS_FILE}` ||
      normalized === `${PLUGINS_DIR}/${KNOWN_MARKETPLACES_FILE}`
    ) {
      return true;
    }
    for (const subdir of PLUGIN_SETTINGS_SUBDIRS) {
      if (normalized.startsWith(`${PLUGINS_DIR}/${subdir}/`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Check if a root-level entry (file or directory created directly under
   * .factory) is relevant enough to warrant rebuilding watchers.
   */
  static isRelevantRootEntry(
    relativePath: string,
    legacyHooksSourceActive = false
  ): boolean {
    const normalized = stripAtomicTempSuffix(
      relativePath.replace(/[\\]/g, '/')
    );
    // Ignore nested paths (depth 0 watcher should only fire for direct children)
    if (normalized.includes('/')) return false;

    const relevantNames = new Set([
      SETTINGS_FILE_NAME,
      SETTINGS_LOCAL_FILE_NAME,
      MCP_FILE_NAME,
      HOOKS_FILE_NAME,
      DROIDS_DIR_NAME,
      OUTPUT_STYLES_DIR_NAME,
      SKILLS_DIR_NAME,
      COMMANDS_DIR_NAME,
      PLUGINS_DIR,
    ]);
    if (legacyHooksSourceActive) {
      relevantNames.add(LEGACY_HOOKS_DIR_NAME);
    }
    return relevantNames.has(normalized);
  }

  private isLegacyHooksSourceActive(): boolean {
    return !fs.existsSync(path.join(this.folderPath, HOOKS_FILE_NAME));
  }

  private isRelevantChange(relativePath: string): boolean {
    return FactorySettingsFolder.isRelevantChange(
      relativePath,
      this.isLegacyHooksSourceActive()
    );
  }

  private isRelevantRootEntry(relativePath: string): boolean {
    return FactorySettingsFolder.isRelevantRootEntry(
      relativePath,
      this.isLegacyHooksSourceActive()
    );
  }

  private scheduleChange(): void {
    if (!this.isWatching) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.emit('change', { folderPath: this.folderPath });
    }, DEBOUNCE_MS);
  }

  // ===========================================================================
  // General Settings (settings.json)
  // ===========================================================================

  private async loadGeneralWithLayers(): Promise<{
    general: GeneralSettings | undefined;
    layers: SettingsFileLayer[];
  }> {
    const sharedPath = path.join(this.folderPath, SETTINGS_FILE_NAME);
    const localPath = path.join(this.folderPath, SETTINGS_LOCAL_FILE_NAME);
    const [shared, local] = await Promise.all([
      FactorySettingsFolder.loadGeneralFromFile(sharedPath),
      FactorySettingsFolder.loadGeneralFromFile(localPath),
    ]);

    const sharedGeneral =
      shared.status === 'loaded' ? shared.settings : undefined;
    const localGeneral = local.status === 'loaded' ? local.settings : undefined;
    const general =
      sharedGeneral || localGeneral
        ? { ...sharedGeneral, ...localGeneral }
        : undefined;

    return {
      general,
      layers: [
        FactorySettingsFolder.toSettingsFileLayer(
          localPath,
          'settings-local',
          local
        ),
        FactorySettingsFolder.toSettingsFileLayer(
          sharedPath,
          'settings',
          shared
        ),
      ].filter((layer): layer is SettingsFileLayer => layer !== undefined),
    };
  }

  private static toSettingsFileLayer(
    filePath: string,
    kind: SettingsFileLayer['kind'],
    result: GeneralFileLoadResult
  ): SettingsFileLayer | undefined {
    if (result.status === 'missing') {
      return undefined;
    }
    if (result.status === 'error') {
      return {
        filePath,
        kind,
        error: {
          code: result.code,
          message: result.message,
        },
      };
    }
    return {
      filePath,
      kind,
      settings: { general: result.settings },
    };
  }

  private static async loadGeneralFromFile(
    filePath: string
  ): Promise<GeneralFileLoadResult> {
    try {
      const content = await readRegularFileText(filePath);
      const errors: ParseError[] = [];
      const parsed: unknown = parseJsonc(content, errors);
      if (errors.length > 0) {
        return {
          status: 'error',
          code: SettingsFileLayerErrorCode.InvalidJson,
          message: `Invalid JSON (${errors.length} parse ${
            errors.length === 1 ? 'error' : 'errors'
          })`,
        };
      }
      if (!isObjectRecord(parsed)) {
        return {
          status: 'error',
          code: SettingsFileLayerErrorCode.NotObject,
          message: 'Settings file root must be an object',
        };
      }

      const settings = normalizeGeneralSettings(parsed);
      if (
        settings.customModels !== undefined &&
        !Array.isArray(settings.customModels)
      ) {
        settings.customModels = undefined;
      }
      return {
        status: 'loaded',
        settings: settings as GeneralSettings,
      };
    } catch (error) {
      if (isMissingFileError(error, filePath)) {
        return { status: 'missing' };
      }
      logWarn('Failed to load settings file', {
        path: filePath,
        error,
      });
      return {
        status: 'error',
        code: SettingsFileLayerErrorCode.Unreadable,
        message:
          error instanceof Error ? error.message : 'Could not read settings',
      };
    }
  }

  /**
   * Persist hooks to hooks.json.
   * Note: Does NOT remove hooks from settings.json - both sources are supported.
   */
  private async persistHooksJson(hooks: HookSettings): Promise<void> {
    const filePath = path.join(this.folderPath, HOOKS_FILE_NAME);

    const content = JSON.stringify(hooks, null, 2);
    await writeSettingsFile(filePath, content);
    await this.archiveLegacyHooksFile();
  }

  private async archiveLegacyHooksFile(): Promise<void> {
    const legacyPath = path.join(
      this.folderPath,
      LEGACY_HOOKS_DIR_NAME,
      HOOKS_FILE_NAME
    );
    const migratedPath = path.join(
      this.folderPath,
      LEGACY_HOOKS_DIR_NAME,
      MIGRATED_HOOKS_FILE_NAME
    );

    try {
      await fs.promises.rename(legacyPath, migratedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      logWarn('Failed to archive legacy hooks file after migration', {
        path: legacyPath,
        error,
      });
    }
  }

  // ===========================================================================
  // MCP Settings (mcp.json)
  // ===========================================================================

  private async loadMcp(): Promise<McpSettings | undefined> {
    const filePath = path.join(this.folderPath, MCP_FILE_NAME);

    try {
      const exists = await fileExists(filePath);
      if (!exists) return undefined;

      const content = await fs.promises.readFile(filePath, 'utf-8');
      const mcpErrors: ParseError[] = [];
      const parsed = parseJsonc(content, mcpErrors) as {
        mcpServers?: Record<string, McpServerConfig>;
        persistentPermissions?: McpSettings['persistentPermissions'];
      };
      if (mcpErrors.length > 0) return undefined;

      const mcpServers =
        parsed.mcpServers && typeof parsed.mcpServers === 'object'
          ? parsed.mcpServers
          : {};

      return {
        mcpServers,
        persistentPermissions: parsed.persistentPermissions,
      };
    } catch (error) {
      if (isMissingFileError(error, filePath)) return undefined;
      logWarn('Failed to load mcp.json', { path: filePath, error });
      return undefined;
    }
  }

  private async persistMcp(data: McpSettings): Promise<void> {
    const filePath = path.join(this.folderPath, MCP_FILE_NAME);
    const content = JSON.stringify(data, null, 2);
    await writeSettingsFile(filePath, content);
  }

  // ===========================================================================
  // Droids (droids/*.md)
  // ===========================================================================

  private async loadDroids(): Promise<CustomDroidSettings | undefined> {
    const droidsDir = path.join(this.folderPath, DROIDS_DIR_NAME);

    try {
      const exists = await directoryExists(droidsDir);
      if (!exists) return undefined;

      const files = await fs.promises.readdir(droidsDir);
      const mdFiles = files.filter((f) => f.endsWith('.md'));

      if (mdFiles.length === 0) return undefined;

      const location = FactorySettingsFolder.determineLocation(this.folderPath);

      const droidPromises = mdFiles.map((file) => {
        const filePath = path.join(droidsDir, file);
        return loadDroidFile(filePath, location);
      });

      const results = await Promise.all(droidPromises);
      const droids = results.filter((d): d is CustomDroid => d !== null);

      if (droids.length === 0) return undefined;

      return { customDroids: droids };
    } catch (error) {
      logWarn('Failed to load droids directory', { path: droidsDir, error });
      return undefined;
    }
  }

  private async persistDroids(data: CustomDroidSettings): Promise<void> {
    const droidsDir = path.join(this.folderPath, DROIDS_DIR_NAME);
    await fs.promises.mkdir(droidsDir, { recursive: true });

    const droidsToWrite = data.customDroids ?? [];

    const sanitizeFileName = (name: string): string =>
      name.replace(/[/\\]/g, '-').replace(/\.\./g, '').replace(/^\.+/, '');

    const expectedFiles = new Set(
      droidsToWrite.map((d) => `${sanitizeFileName(d.metadata.name)}.md`)
    );

    const resolvedDroidsDir = path.resolve(droidsDir);

    // Listed before any write starts: a write rejecting during this await
    // would have no handler yet and surface as an unhandled rejection.
    const existingFiles = await fs.promises
      .readdir(droidsDir)
      .catch(() => [] as string[]);

    const writePromises = droidsToWrite.map(async (droid) => {
      const safeName = sanitizeFileName(droid.metadata.name);
      const fileName = `${safeName}.md`;
      const filePath = path.join(droidsDir, fileName);

      const resolvedPath = path.resolve(filePath);
      if (!resolvedPath.startsWith(resolvedDroidsDir + path.sep)) {
        throw new MetaError(
          'Invalid droid name contains path traversal characters'
        );
      }

      const newContent = FactorySettingsFolder.stringifyDroid(
        droid.systemPrompt,
        droid.metadata
      );

      // Only write if content has changed to avoid unnecessary file modifications
      // This fixes the bug where droid files were modified on every load (Issue #547)
      const existingContent = await fs.promises
        .readFile(filePath, 'utf-8')
        .catch(() => null);

      if (existingContent !== newContent) {
        await writeFileAtomic(filePath, newContent);
      }
    });

    const deletePromises = existingFiles
      .filter((f) => f.endsWith('.md') && !expectedFiles.has(f))
      .map((f) =>
        fs.promises.unlink(path.join(droidsDir, f)).catch((error) => {
          logException(error, 'Failed to delete orphaned droid file', {
            path: path.join(droidsDir, f),
          });
        })
      );

    await settleAll([...writePromises, ...deletePromises]);
  }

  // ===========================================================================
  // Output styles (output-styles/*.md)
  // ===========================================================================

  private async loadOutputStyles(): Promise<OutputStyleSettings | undefined> {
    const stylesDir = path.join(this.folderPath, OUTPUT_STYLES_DIR_NAME);

    try {
      if (!(await directoryExists(stylesDir))) return undefined;

      const mdFiles = (await fs.promises.readdir(stylesDir))
        .filter((file) => file.endsWith('.md'))
        .sort();
      if (mdFiles.length === 0) return undefined;

      const settings = await Promise.all(
        mdFiles.map((file) => {
          const filePath = path.join(stylesDir, file);
          return loadOutputStyleFile({
            filePath,
            id: createFileOutputStyleId(this.folderPath, filePath),
            source: { type: 'file', rootPath: this.folderPath },
          });
        })
      );
      return {
        definitions: settings.flatMap((result) => result.definitions),
        issues: settings.flatMap((result) => result.issues),
      };
    } catch (error) {
      logWarn('Failed to load output styles directory', {
        path: stylesDir,
        error,
      });
      return undefined;
    }
  }

  // ===========================================================================
  // Skills (skills/{name}/SKILL.md)
  // ===========================================================================

  private async loadSkills(): Promise<SkillSettings | undefined> {
    const skillsDir = path.join(this.folderPath, SKILLS_DIR_NAME);

    try {
      const exists = await directoryExists(skillsDir);
      if (!exists) return undefined;

      const skillDirPaths = await findSkillDirectories(skillsDir);
      if (skillDirPaths.length === 0) return undefined;

      const droidLocation = FactorySettingsFolder.determineLocation(
        this.folderPath
      );
      const location =
        droidLocation === DroidLocation.Personal
          ? SkillLocation.Personal
          : SkillLocation.Project;

      const skillPromises = skillDirPaths.map((dirPath) => {
        const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
        return loadSkillFile(promptFile, location);
      });

      const results = await Promise.all(skillPromises);
      const skills = results.filter((s): s is Skill => s !== null);

      return skills.length > 0 ? skills : undefined;
    } catch (error) {
      logWarn('Failed to load skills directory', { path: skillsDir, error });
      return undefined;
    }
  }

  // ===========================================================================
  // Hooks (canonical hooks.json, with transitional legacy fallback)
  // ===========================================================================

  /** All inputs to loadHooks, including absent fallbacks that could appear during discovery. */
  hookInputPaths(): string[] {
    return [
      SETTINGS_FILE_NAME,
      HOOKS_FILE_NAME,
      path.join(LEGACY_HOOKS_DIR_NAME, HOOKS_FILE_NAME),
    ].map((name) => path.join(this.folderPath, name));
  }

  /** Bind only fallback hook content; unrelated settings and credentials never enter sync state. */
  async observeHookFallbacks(): Promise<{
    settingsHash?: string;
    legacyHash?: string;
  }> {
    const raw = await this.readSettingsJsonRaw();
    const legacy = await readConfigFile({
      rootPath: this.folderPath,
      relativePath: `${LEGACY_HOOKS_DIR_NAME}/${HOOKS_FILE_NAME}`,
      maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
      allowMissing: true,
    });
    return {
      settingsHash:
        raw.hooks === undefined
          ? undefined
          : createHash('sha256')
              .update(JSON.stringify(raw.hooks))
              .digest('hex'),
      legacyHash: legacy
        ? createHash('sha256').update(legacy.bytes).digest('hex')
        : undefined,
    };
  }

  /** A synced effective hook set replaces its fallback sources, not unrelated settings. */
  async clearHookFallbacks(
    expected: Awaited<
      ReturnType<FactorySettingsFolder['observeHookFallbacks']>
    >,
    guard: ConfigCommitGuard
  ): Promise<void> {
    const current = await this.observeHookFallbacks();
    // Absence is an idempotent retry after a completed removal. Changed content needs a new review.
    if (
      (current.settingsHash &&
        current.settingsHash !== expected.settingsHash) ||
      (current.legacyHash && current.legacyHash !== expected.legacyHash)
    )
      throw new MetaError('Hook fallback changed; review before removing it');
    const legacyPath = `${LEGACY_HOOKS_DIR_NAME}/${HOOKS_FILE_NAME}`;
    if (current.legacyHash) {
      await guard.beforeCommit();
      const legacy = readConfigFileSync({
        rootPath: this.folderPath,
        relativePath: legacyPath,
        maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
        allowMissing: true,
      });
      if (
        legacy &&
        createHash('sha256').update(legacy.bytes).digest('hex') !==
          current.legacyHash
      )
        throw new MetaError('Hook fallback changed before removal');
      guard.assertCanCommit();
      if (legacy) fs.unlinkSync(path.join(this.folderPath, legacyPath));
    }
    if (current.settingsHash) {
      const raw = await this.readSettingsJsonRaw();
      if (
        raw.hooks !== undefined &&
        createHash('sha256').update(JSON.stringify(raw.hooks)).digest('hex') !==
          current.settingsHash
      )
        throw new MetaError('Hook fallback changed before removal');
      const result = await this.patchSettingsJsonRaw(
        { hooks: undefined },
        {
          expectedRaw: raw,
          beforeCommit: guard.beforeCommit,
          commitCheck: () => {
            guard.assertCanCommit();
            return true;
          },
        }
      );
      if (result.kind === 'rejected')
        throw new MetaError('Hook fallback changed before removal');
    }
  }

  /**
   * Load hooks from the canonical hooks.json file, or from the previous nested
   * path only while hooks.json is absent, then merge with settings.json.
   * The active hooks file takes precedence over settings.json per event type.
   */
  private async loadHooks(): Promise<HookSettings | undefined> {
    const [hooksJsonHooks, settingsJsonHooks] = await Promise.all([
      this.loadHooksFromHooksJson(),
      this.loadHooksFromSettingsJson(),
    ]);

    return FactorySettingsFolder.mergeHookSettings(
      hooksJsonHooks,
      settingsJsonHooks
    );
  }

  /**
   * Merge hook settings from two sources.
   * Primary (the active hooks file) takes precedence over secondary
   * (settings.json) per event type.
   */
  private static mergeHookSettings(
    primary: HookSettings | undefined,
    secondary: HookSettings | undefined
  ): HookSettings | undefined {
    if (!primary && !secondary) return undefined;
    if (!primary) return secondary;
    if (!secondary) return primary;

    // The active hooks file overrides settings.json per event type.
    return {
      ...secondary,
      ...primary,
    };
  }

  private async loadHooksFromSettingsJson(): Promise<HookSettings | undefined> {
    const filePath = path.join(this.folderPath, SETTINGS_FILE_NAME);

    try {
      const content = await readRegularFileText(filePath);
      const hooksSettingsErrors: ParseError[] = [];
      const parsed = parseJsonc(content, hooksSettingsErrors) as {
        hooks?: unknown;
      };
      if (hooksSettingsErrors.length > 0) return undefined;

      if (parsed.hooks === undefined) return undefined;

      warnOnUnknownHookEventKeys(parsed.hooks, { path: filePath });
      const result = HookSettingsSchema.safeParse(parsed.hooks);
      if (!result.success) {
        logWarn('Invalid hooks in settings.json, ignoring', { path: filePath });
        return undefined;
      }

      return result.data;
    } catch (error) {
      if (isMissingFileError(error, filePath)) return undefined;
      logWarn('Failed to load hooks from settings.json', {
        path: filePath,
        error,
      });
      return undefined;
    }
  }

  private async loadHooksFromHooksJson(): Promise<HookSettings | undefined> {
    const canonicalPath = path.join(this.folderPath, HOOKS_FILE_NAME);
    if (await fileExists(canonicalPath)) {
      return this.loadHooksFromFile(canonicalPath, HOOKS_FILE_NAME);
    }

    const legacyPath = path.join(
      this.folderPath,
      LEGACY_HOOKS_DIR_NAME,
      HOOKS_FILE_NAME
    );
    return this.loadHooksFromFile(
      legacyPath,
      `${LEGACY_HOOKS_DIR_NAME}/${HOOKS_FILE_NAME}`
    );
  }

  private async loadHooksFromFile(
    filePath: string,
    sourceName: string
  ): Promise<HookSettings | undefined> {
    try {
      const exists = await fileExists(filePath);
      if (!exists) return undefined;

      const content = await fs.promises.readFile(filePath, 'utf-8');
      const hooksFileErrors: ParseError[] = [];
      const parsed = parseJsonc(content, hooksFileErrors);
      if (hooksFileErrors.length > 0) return undefined;

      warnOnUnknownHookEventKeys(parsed, { path: filePath, name: sourceName });
      const result = HookSettingsSchema.safeParse(parsed);
      if (!result.success) {
        logWarn('Invalid hooks file, ignoring', {
          path: filePath,
          name: sourceName,
        });
        return undefined;
      }

      return result.data;
    } catch (error) {
      if (isMissingFileError(error, filePath)) return undefined;
      logWarn('Failed to load hooks file', {
        path: filePath,
        name: sourceName,
        error,
      });
      return undefined;
    }
  }

  // ===========================================================================
  // Commands (commands/*)
  // ===========================================================================

  private async loadCommands(): Promise<CustomCommandSettings | undefined> {
    const commandsDir = path.join(this.folderPath, COMMANDS_DIR_NAME);

    try {
      const exists = await directoryExists(commandsDir);
      if (!exists) return undefined;

      const filePaths = await findCommandFiles(commandsDir);
      if (filePaths.length === 0) return undefined;

      const source = FactorySettingsFolder.determineCommandSource(
        this.folderPath
      );

      const commandPromises = filePaths.map((fp) =>
        loadCommandFile(fp, source)
      );

      const results = await Promise.all(commandPromises);
      const commands = results.filter((c): c is CustomCommand => c !== null);

      return commands.length > 0 ? commands : undefined;
    } catch (error) {
      logWarn('Failed to load commands directory', {
        path: commandsDir,
        error,
      });
      return undefined;
    }
  }

  // ===========================================================================
  // Static Utility Methods
  // ===========================================================================

  private static determineLocation(folderPath: string): DroidLocation {
    const homeFactoryDir = path.join(getFactoryHome(), getFactoryDirName());
    if (isPathEqualOrDescendant(folderPath, homeFactoryDir)) {
      return DroidLocation.Personal;
    }
    return DroidLocation.Project;
  }

  private static determineCommandSource(folderPath: string): CommandSource {
    const homeFactoryDir = path.join(getFactoryHome(), '.factory');
    if (isPathEqualOrDescendant(folderPath, homeFactoryDir)) {
      return CommandSource.Global;
    }
    return CommandSource.Workspace;
  }

  private static stringifyDroid(
    systemPrompt: string,
    metadata: DroidMetadata
  ): string {
    const yamlMetadata: Record<string, unknown> = {};

    if (metadata.name) yamlMetadata.name = metadata.name;
    if (metadata.description) yamlMetadata.description = metadata.description;
    if (metadata.model) yamlMetadata.model = metadata.model;
    if (metadata.reasoningEffort)
      yamlMetadata.reasoningEffort = metadata.reasoningEffort;

    if (metadata.tools) {
      if (Array.isArray(metadata.tools)) {
        yamlMetadata.tools = metadata.tools.join(', ');
      } else if (typeof metadata.tools === 'string') {
        yamlMetadata.tools = metadata.tools;
      }
    }

    if (metadata.mcpServers !== undefined) {
      yamlMetadata.mcpServers = metadata.mcpServers;
    }

    if (metadata.version) yamlMetadata.version = metadata.version;

    const yamlContent = yaml.dump(yamlMetadata, {
      lineWidth: -1,
      quotingType: '"',
      forceQuotes: false,
    });

    // Use single newline after frontmatter to match standard format
    // and ensure idempotent output on repeated persist cycles
    return `---\n${yamlContent}---\n${systemPrompt.trimStart()}`;
  }

  /**
   * Parse customModels from settings.json (camelCase format).
   * Auto-generates id, index, displayName, noImageSupport when missing.
   */
  static parseCustomModelsFromSettings(
    models: unknown[]
  ): CustomModelSettings | undefined {
    return parseCustomModelsFromGeneralSettings(models);
  }
}

/** Probe only sandbox-allowed settings files with the shared/local settings parser. */
export async function hasPluginDeclarationsInSettingsFolder(
  folderPath: string,
  allowedFiles: string[]
): Promise<boolean> {
  return FactorySettingsFolder.hasPluginDeclarations(folderPath, allowedFiles);
}
