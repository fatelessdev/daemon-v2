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
  HookSettingsIssueOutcome,
  type CustomCommand,
  type CustomCommandSettings,
  type CustomDroid,
  type CustomDroidSettings,
  type CustomModelSettings,
  type DroidMetadata,
  type GeneralSettings,
  type HookSettings,
  type McpServerConfig,
  type McpSettings,
  type OutputStyleSettings,
  type Settings,
  type AuthoredSettings,
  type Skill,
  type SkillSettings,
} from '@factory/common/settings';
import { DroidHookEventSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  DroidLocation,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertAuthoredSettings } from '@factory/utils/settings';

import { getFactoryHome } from '../../cli/src';
import { withFileLock } from '../../file-lock/src';
import {
  collectTreeCoverage,
  createFileOutputStyleId,
  directoryExists,
  fileExists,
  findCommandFiles,
  findSkillDirectories,
  isSkillTreeChange,
  loadCommandFile,
  loadDroidFile,
  loadOutputStyleFile,
  loadSkillFile,
  type TreeCoverage,
} from '../../frontmatter/src';
import {
  isMissingFileError,
  readRegularFileTextSync,
  readRegularFileTextSyncIfExists,
} from '../../json-store/src';
import {
  INSTALLED_PLUGINS_FILE,
  KNOWN_MARKETPLACES_FILE,
  PLUGIN_SETTINGS_SUBDIRS,
  PLUGINS_DIR,
} from '../../plugins/src/constants';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';
import { readConfigFileSync } from './config-sync/files';
import {
  HOOKS_FILE_NAME,
  INVALID_HOOKS_FILE_REASON,
  INVALID_SETTINGS_FILE_REASON,
  MCP_FILE_NAME,
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
} from './constants';
import {
  RawSettingsMutationRejection,
  SettingsFileLayerErrorCode,
  SettingsHookFileKind,
  UserSettingsFileWriteOutcome,
} from './enums';
import { hasBoundedRecursiveWatch, LinkWatcher } from './fileWatchers';
import { parseJsoncText, stripUtf8Bom } from './jsonc';
import { mergeHookFiles } from './mergeHooks';
import {
  normalizeGeneralSettings,
  parseCustomModelsFromSettings as parseCustomModelsFromGeneralSettings,
  HookObjectSchema,
  isObjectRecord,
  parseHookSettings,
  parseHookSettingsFile,
} from './SettingsParsing';
import {
  isSettingsFileCommitted,
  resolveSettingsFileLockPath,
  writeSettingsFile,
} from './userSettingsFiles';

import type { ConfigCommitGuard } from './config-sync/types';
import type {
  HookPreferences,
  HookSettingsParseResult,
  HooksFileRead,
  RawAuthoredSettingsPatch,
  LoadedSettingsFolder,
  RawSettingsMutationOptions,
  RawSettingsMutationResult,
  SettingsFileLayer,
  SettingsHookFile,
  SettingsJsonRead,
} from './types';

const DROIDS_DIR_NAME = 'droids';
const OUTPUT_STYLES_DIR_NAME = 'output-styles';
const SKILLS_DIR_NAME = 'skills';
const COMMANDS_DIR_NAME = 'commands';
const LEGACY_HOOKS_DIR_NAME = 'hooks';
const MIGRATED_HOOKS_FILE_NAME = 'hooks.migrated.json';
const SKILL_PROMPT_FILE = 'SKILL.md';

type SettingsFileName =
  | typeof SETTINGS_FILE_NAME
  | typeof SETTINGS_LOCAL_FILE_NAME;

const DEBOUNCE_MS = 300;
const PREFERENCE_WRITE_ATTEMPTS = 3;

/** Whether a commit found the file changed since its read and wrote nothing. */
const CONFLICTED: Readonly<Record<UserSettingsFileWriteOutcome, boolean>> = {
  [UserSettingsFileWriteOutcome.Committed]: false,
  [UserSettingsFileWriteOutcome.Conflict]: true,
};

type SettingsFileWriteOptions = RawSettingsMutationOptions & {
  /** Replace the authored document instead of touching only the patch keys. */
  replaceRoot?: boolean;
  fileName?: SettingsFileName;
};

/** A surgical settings edit computed from `snapshot`, not yet written. */
type PreparedSettingsWrite = {
  kind: 'prepared';
  fileName: SettingsFileName;
  /** The file's bytes when read; null when it did not exist. */
  snapshot: string | null;
  content: string;
};
type RejectedSettingsWrite = Extract<
  RawSettingsMutationResult,
  { kind: 'rejected' }
>;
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

function hooksFileChanged(filePath: string): MetaError {
  return new MetaError('The hooks file changed since this save read it', {
    path: filePath,
    reason: RawSettingsMutationRejection.SettingsChanged,
  });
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
async function settleAll<T>(writes: Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(writes)).map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/**
 * Refuses a hooks save while the active hooks file has invalid entries: the
 * caller's hooks hold only what loaded, so the write would delete ignored
 * entries and invalid options from disk along with the warning that names
 * them. An entry that never matches loaded unchanged, so a save keeps it.
 */
function assertHooksFileValid({ issues }: HooksFileRead): void {
  const issue = issues.find(
    (candidate) => candidate.outcome !== HookSettingsIssueOutcome.NeverMatches
  );
  if (issue) {
    throw new MetaError(
      'Hooks file has invalid entries; fix them before saving hooks',
      { path: issue.source, reason: INVALID_HOOKS_FILE_REASON }
    );
  }
}

/** Serialize a droid to the markdown its `droids/*.md` file holds. */
export function stringifyDroid(
  systemPrompt: string,
  metadata: DroidMetadata
): string {
  const yamlMetadata: Record<string, unknown> = {};

  if (metadata.name) yamlMetadata.name = metadata.name;
  if (metadata.description) yamlMetadata.description = metadata.description;
  if (metadata.model) yamlMetadata.model = metadata.model;
  if (metadata.reasoningEffort)
    yamlMetadata.reasoningEffort = metadata.reasoningEffort;

  // An empty list or string restricts the droid to the hidden tools; only an
  // omitted `tools` grants every tool, so presence decides, not truthiness.
  if (metadata.tools !== undefined) {
    yamlMetadata.tools = Array.isArray(metadata.tools)
      ? metadata.tools.join(', ')
      : metadata.tools;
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
 * FactorySettingsFolder - File I/O operations for .factory folders
 *
 * Instance-based class that can optionally watch for file changes and emit events.
 */
export class FactorySettingsFolder extends EventEmitter {
  private readonly folderPath: string;

  private watcher: FSWatcher | null = null;

  /** Set from `startWatching` until `stopWatching`, and only then. */
  private links: LinkWatcher | null = null;

  private debounceTimer: NodeJS.Timeout | null = null;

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
    const { general, layers } = FactorySettingsFolder.loadGeneralWithLayers(
      this.folderPath
    );
    const mcp = this.loadMcp();
    const [droids, skills, outputStyles, hooks, commands] = await Promise.all([
      this.loadDroids(),
      this.loadSkills(),
      this.loadOutputStyles(),
      this.loadHooks(),
      this.loadCommands(),
    ]);

    return {
      effective: {
        general,
        mcp,
        droids,
        skills,
        outputStyles,
        hooks: mergeHookFiles(hooks.files),
        ...(hooks.issues.length > 0 && { hookIssues: hooks.issues }),
        commands,
      },
      layers,
      hookFiles: hooks.files,
    };
  }

  /** Cheap plugin declaration probe using the same shared/local parser as settings loading. */
  static hasPluginDeclarations(
    folderPath: string,
    allowedFiles: string[]
  ): boolean {
    const results = [SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME]
      .map((name) => path.join(folderPath, name))
      .filter((file) => allowedFiles.includes(file))
      .map((file) => this.loadGeneralFromFile(file));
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
    await this.persistInternal(data, false, await this.readHooksFile());
  }

  async persistUnderSettingsLock(
    data: AuthoredSettings,
    hooksFile: HooksFileRead,
    localPreferences?: HookPreferences
  ): Promise<void> {
    await this.persistInternal(data, true, hooksFile, localPreferences);
  }

  private async persistInternal(
    data: AuthoredSettings,
    settingsLockHeld: boolean,
    hooksFile: HooksFileRead,
    localPreferences?: HookPreferences
  ): Promise<void> {
    assertAuthoredSettings(data);
    // Checked before any write so a refused hooks save leaves every file as it was.
    if (data.hooks != null) assertHooksFileValid(hooksFile);
    await fs.promises.mkdir(this.folderPath, { recursive: true });
    if (localPreferences) {
      await this.persistLocalHookPreferences(localPreferences, data.general);
    } else if (data.general != null) {
      // Write general settings to settings.json (without hooks)
      const write = () =>
        this.patchSettingsJsonRawUnlocked(
          { ...data.general },
          { replaceRoot: true }
        );
      if (settingsLockHeld) {
        await write();
      } else {
        const filePath = path.join(this.folderPath, SETTINGS_FILE_NAME);
        await withFileLock(resolveSettingsFileLockPath(filePath), write);
      }
    }

    const promises: Promise<void>[] = [];

    if (data.hooks != null) {
      promises.push(this.persistHooksJson(data.hooks, hooksFile));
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
   * settings.json as one strict read, with the hook entries in it. A hooks
   * write takes the events it copies from this read. Throws when the file
   * cannot be read, or not strictly.
   */
  async readSettingsJson(): Promise<SettingsJsonRead | undefined> {
    const filePath = path.join(this.folderPath, SETTINGS_FILE_NAME);
    const read = this.readSettingsJsonRawWithContent();
    if (!read) return undefined;
    return {
      ...read,
      filePath,
      ...(read.parsed.hooks === undefined
        ? { hooks: undefined, issues: [] }
        : parseHookSettings(read.parsed.hooks, filePath, ['hooks'])),
    };
  }

  /**
   * Read settings.json and return both its raw text and parsed object.
   * Returns undefined when the file does not exist.
   * Throws when the file exists but contains invalid JSON/JSONC, or is not
   * an object, so callers don't silently treat a malformed file as empty.
   */
  private readSettingsJsonRawWithContent(
    fileName: SettingsFileName = SETTINGS_FILE_NAME
  ): { content: string; parsed: Record<string, unknown> } | undefined {
    const filePath = path.join(this.folderPath, fileName);
    let content: string;
    try {
      content = readRegularFileTextSync(filePath);
    } catch (error) {
      if (isMissingFileError(error, filePath)) {
        return undefined;
      }
      throw error;
    }

    const text = stripUtf8Bom(content);
    const errors: ParseError[] = [];
    const tree = parseJsoncTree(text, errors);
    // The AST evaluator preserves __proto__ as data. Cloning retains the
    // plain-record shape expected by guarded raw writes.
    const parsed: unknown = tree && structuredClone(getNodeValue(tree));
    if (errors.length > 0) {
      throw new MetaError(`${fileName} contains invalid JSON/JSONC`, {
        path: filePath,
        reason: INVALID_SETTINGS_FILE_REASON,
        code: SettingsFileLayerErrorCode.InvalidJson,
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new MetaError(`${fileName} must contain a JSON object`, {
        path: filePath,
        reason: INVALID_SETTINGS_FILE_REASON,
        code: SettingsFileLayerErrorCode.NotObject,
      });
    }
    const propertyNames: Set<string>[] = [];
    visitJsonc(text, {
      onObjectBegin: () => {
        propertyNames.push(new Set());
      },
      onObjectProperty: (property) => {
        const names = propertyNames.at(-1)!;
        if (names.has(property)) {
          throw new MetaError(`${fileName} contains duplicate properties`, {
            path: filePath,
            reason: INVALID_SETTINGS_FILE_REASON,
            code: SettingsFileLayerErrorCode.DuplicateProperty,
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
    return this.readSettingsJsonRawWithContent()?.parsed ?? {};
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

  /**
   * Saves hook preferences into settings.local.json, and the general settings
   * when given. Every file is prepared and checked against its read before
   * any commit of an attempt starts, so a malformed or changed file stops
   * that attempt before either commit. settings.json's precondition is the
   * document read when the save began, taken before either file is
   * prepared: a retry rebuilds it over a comment or formatting edit but never
   * deletes a value another writer saved. It cannot be rebuilt over a newer
   * value, so it commits first, and settings.local.json, rebuilt from each
   * fresh read, commits only after it; a file leaves `pending` once its
   * commit lands and is never written again. Rejects after
   * `PREFERENCE_WRITE_ATTEMPTS` attempts that each saw a change, leaving
   * settings.local.json untouched unless settings.json committed.
   */
  private async persistLocalHookPreferences(
    preferences: HookPreferences,
    general: GeneralSettings | undefined
  ): Promise<void> {
    const prepareLocal = async () => {
      const raw =
        this.readSettingsJsonRawWithContent(SETTINGS_LOCAL_FILE_NAME)?.parsed ??
        {};
      const hooks = {
        ...HookObjectSchema.safeParse(raw.hooks).data,
        ...preferences,
      };
      return await this.prepareSettingsJsonRaw(
        { hooks },
        { expectedRaw: raw, fileName: SETTINGS_LOCAL_FILE_NAME }
      );
    };
    let pending = [prepareLocal];
    if (general) {
      const expectedRaw = await this.readSettingsJsonRaw();
      pending.unshift(() =>
        this.prepareSettingsJsonRaw(
          { ...general },
          { expectedRaw, replaceRoot: true }
        )
      );
    }
    for (let attempt = 0; attempt < PREFERENCE_WRITE_ATTEMPTS; attempt += 1) {
      const writes: PreparedSettingsWrite[] = [];
      for (const prepare of pending) {
        const write = await prepare();
        if (write.kind === 'rejected') break;
        writes.push(write);
      }
      const ready =
        writes.length === pending.length &&
        writes.every((write) => this.isUnchangedSince(write));
      if (!ready) continue;
      for (const write of writes) {
        if (CONFLICTED[await this.commitSettingsJsonRaw(write)]) break;
        pending = pending.slice(1);
      }
      if (pending.length === 0) return;
    }
    throw new MetaError('Settings changed while saving hook preferences', {
      path: this.folderPath,
      reason: RawSettingsMutationRejection.SettingsChanged,
      attempt: PREFERENCE_WRITE_ATTEMPTS,
    });
  }

  /**
   * Reads the file, refuses a snapshot that no longer matches `expectedRaw`,
   * and computes the surgical edit. Commits no settings-file content; may
   * create the settings folder.
   */
  private async prepareSettingsJsonRaw(
    patch: RawAuthoredSettingsPatch,
    options: SettingsFileWriteOptions
  ): Promise<PreparedSettingsWrite | RejectedSettingsWrite> {
    assertAuthoredSettings(patch);
    const existing = this.readSettingsJsonRawWithContent(options.fileName);
    if (
      options.expectedRaw &&
      !isDeepStrictEqual(options.expectedRaw, existing?.parsed ?? {})
    ) {
      return {
        kind: 'rejected',
        reason: RawSettingsMutationRejection.SettingsChanged,
      };
    }
    const fileName = options.fileName ?? SETTINGS_FILE_NAME;
    const raw = existing?.parsed ?? {};
    // The rewrite drops a byte order mark; the commit check compares raw bytes.
    let content = stripUtf8Bom(existing?.content ?? '{}');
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
    // persist() replaces the authored general document; raw patches touch
    // named keys. settings.json's hooks are not part of that document, so a
    // replacement leaves them as authored.
    const keys = options.replaceRoot
      ? new Set(
          [...Object.keys(raw), ...Object.keys(patch)].filter(
            (key) => key !== 'hooks'
          )
        )
      : Object.keys(patch);
    for (const key of keys)
      update(
        [key],
        Object.hasOwn(raw, key) ? raw[key] : undefined,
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
    return {
      kind: 'prepared',
      fileName,
      snapshot: existing?.content ?? null,
      content,
    };
  }

  /** Whether the file still holds the bytes the write was prepared from. */
  private isUnchangedSince(write: PreparedSettingsWrite): boolean {
    return (
      readRegularFileTextSyncIfExists(
        path.join(this.folderPath, write.fileName)
      ) === write.snapshot
    );
  }

  private commitSettingsJsonRaw(
    write: PreparedSettingsWrite
  ): Promise<UserSettingsFileWriteOutcome> {
    return writeSettingsFile(
      path.join(this.folderPath, write.fileName),
      write.content,
      write.snapshot
    );
  }

  private async patchSettingsJsonRawUnlocked(
    patch: RawAuthoredSettingsPatch,
    options: SettingsFileWriteOptions = {}
  ): Promise<RawSettingsMutationResult> {
    const prepared = await this.prepareSettingsJsonRaw(patch, options);
    if (prepared.kind === 'rejected') return prepared;
    if (options.beforeCommit) await options.beforeCommit();
    if (options.commitCheck) {
      if (!this.isUnchangedSince(prepared)) {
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
    if (
      prepared.content === prepared.snapshot &&
      isSettingsFileCommitted(
        path.join(this.folderPath, prepared.fileName),
        prepared.content
      )
    ) {
      return { kind: 'unchanged' };
    }
    // A local commit inside writeSettingsFile is synchronous, so no async gap
    // reopens between the guard and the rename; a sealed child's forwarded
    // commit yields, so it carries the snapshot for the supervisor's commit
    // point to compare. A guarded caller reads that late conflict as the
    // same rejection as the check above; an unguarded one has no result
    // channel for it.
    const outcome = await this.commitSettingsJsonRaw(prepared);
    if (!CONFLICTED[outcome]) return { kind: 'committed' };
    if (options.commitCheck) {
      return {
        kind: 'rejected',
        reason: RawSettingsMutationRejection.SettingsChanged,
      };
    }
    throw new MetaError(`${prepared.fileName} changed before its commit`, {
      path: path.join(this.folderPath, prepared.fileName),
      reason: RawSettingsMutationRejection.SettingsChanged,
    });
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Start watching for changes to settings files.
   *
   * Uses one native recursive watcher where `hasBoundedRecursiveWatch()`
   * holds, and a scoped watcher over settings paths elsewhere or when the
   * native watcher fails. A missing folder is awaited at its nearest
   * existing ancestor, and its creation is reported as a change.
   */
  startWatching(): void {
    if (this.links) return;
    this.watchLinks(hasBoundedRecursiveWatch());
  }

  private collectLinkCoverage(): Promise<TreeCoverage> {
    return collectTreeCoverage({
      skills: path.join(this.folderPath, SKILLS_DIR_NAME),
      commands: path.join(this.folderPath, COMMANDS_DIR_NAME),
    });
  }

  /**
   * Covers the skill and command trees through their links, and natively the
   * whole folder. Scoped coverage leaves the other settings to chokidar, and
   * a failed native watcher hands off to scoped coverage.
   */
  private watchLinks(recursive: boolean): void {
    // Bun shares one watch among the handles on a path: a handle opened while
    // another still holds a replaced directory joins it there.
    this.closeWatchers();
    const links = new LinkWatcher({
      root: this.folderPath,
      recursive,
      collect: () => this.collectLinkCoverage(),
      onMemberEvent: (eventType, relativePath) => {
        if (
          relativePath === null ||
          this.isRelevantChange(relativePath) ||
          this.isRelevantRootEntry(relativePath) ||
          isSkillTreeChange(eventType, this.folderPath, relativePath)
        ) {
          this.scheduleChange(eventType === 'rename');
        }
      },
      // chokidar stays on the directory the folder named when it started.
      onRootReplaced: recursive ? undefined : () => this.watchLinks(false),
      onError: recursive
        ? () => {
            if (this.links !== links) return;
            this.watchLinks(false);
            this.scheduleChange();
          }
        : undefined,
    });
    this.links = links;
    // chokidar opens once the folder exists: `links` awaits a missing folder
    // and reports its creation as a replaced root. It records the root's
    // identity when constructed, so constructing it before this check means
    // a folder created after the check still reads to it as replaced.
    if (!recursive && fs.existsSync(this.folderPath)) this.watchSettingsFiles();
  }

  /** Watch the settings paths outside the skill and command trees. */
  private watchSettingsFiles(): void {
    const relevantTopLevelDirs = new Set([
      DROIDS_DIR_NAME,
      OUTPUT_STYLES_DIR_NAME,
      LEGACY_HOOKS_DIR_NAME,
      PLUGINS_DIR,
    ]);

    this.watcher = chokidar.watch(this.folderPath, {
      ignoreInitial: true,
      persistent: true,
      atomic: true,
      ignored: (filePath: string, stats?: fs.Stats) => {
        const relativePath = path.relative(this.folderPath, filePath);
        const parts = relativePath.split(path.sep);
        const [top = '', subdirectory = ''] = parts;
        // `links` covers these trees, links included.
        if (top === SKILLS_DIR_NAME || top === COMMANDS_DIR_NAME) return true;
        // Let chokidar stat unknown entries before we filter them. A symlink's
        // lstat says nothing about its target, so defer it too: chokidar
        // re-checks it with the followed target's stats before watching.
        if (!stats || stats.isSymbolicLink()) return false;
        if (stats.isDirectory()) {
          // Always allow the root folder itself.
          if (!relativePath) return false;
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
          return false;
        }
        // Files: only relevant settings files pass through.
        return !this.isRelevantChange(relativePath);
      },
    });

    this.watcher.on('all', (event, filePath) => {
      const relativePath = path.relative(this.folderPath, filePath);
      if (this.isRelevantChange(relativePath)) {
        this.scheduleChange(event !== 'change');
        return;
      }
      const parts = relativePath.split(path.sep);
      const [topLevel = '', subdirectory = ''] = parts;
      if (
        (event === 'addDir' || event === 'unlinkDir') &&
        ((topLevel === relativePath && this.isRelevantRootEntry(topLevel)) ||
          (topLevel === PLUGINS_DIR &&
            parts.length === 2 &&
            PLUGIN_SETTINGS_SUBDIRS.has(subdirectory)))
      ) {
        this.scheduleChange(true);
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
    if (!this.links) return;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.closeWatchers();
  }

  private closeWatchers(): void {
    this.links?.close();
    this.links = null;
    this.watcher?.close().catch((error) => {
      logWarn('Error closing settings watcher', { error });
    });
    this.watcher = null;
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
    // Command files: commands/*, in any case, because a case-insensitive
    // volume reports the directory as it is spelled on disk.
    if (normalized.toLowerCase().startsWith(`${COMMANDS_DIR_NAME}/`)) {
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
    // A case-insensitive volume reports a new entry as it is spelled on disk.
    return relevantNames.has(normalized.toLowerCase());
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

  /**
   * Emits `change` after the debounce. A structural event also refreshes link
   * coverage, so links created, removed, or retargeted get watched.
   */
  private scheduleChange(refreshLinks = false): void {
    if (!this.links) return;
    if (refreshLinks) void this.links.refreshLinks();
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

  static loadGeneralWithLayers(folderPath: string): {
    general: GeneralSettings | undefined;
    layers: SettingsFileLayer[];
  } {
    const sharedPath = path.join(folderPath, SETTINGS_FILE_NAME);
    const localPath = path.join(folderPath, SETTINGS_LOCAL_FILE_NAME);
    const shared = FactorySettingsFolder.loadGeneralFromFile(sharedPath);
    const local = FactorySettingsFolder.loadGeneralFromFile(localPath);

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

  private static loadGeneralFromFile(filePath: string): GeneralFileLoadResult {
    try {
      const content = readRegularFileTextSync(filePath);
      const { value: parsed, error } = parseJsoncText(content);
      if (error) {
        return {
          status: 'error',
          code: SettingsFileLayerErrorCode.InvalidJson,
          message: `Invalid JSON/JSONC at ${error}`,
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
      // A hand-edited file can hold a turn-off value that is not a list of
      // names. Its readers take `string[]`, and a value kept here could not
      // be cleared by turning the server on again.
      const { disabledOrgMcpServers } = settings;
      if (disabledOrgMcpServers !== undefined) {
        settings.disabledOrgMcpServers = Array.isArray(disabledOrgMcpServers)
          ? disabledOrgMcpServers.filter((name) => typeof name === 'string')
          : undefined;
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
   * Writes hooks.json while the file `read` came from still holds the bytes
   * it found: hooks.json itself, or the active legacy file with hooks.json
   * still absent. Only then is the legacy file archived. Hooks in
   * settings.json and settings.local.json are separate sources and stay
   * where they are.
   */
  private async persistHooksJson(
    hooks: HookSettings,
    read: HooksFileRead
  ): Promise<void> {
    const filePath = path.join(this.folderPath, HOOKS_FILE_NAME);
    const fromLegacy = read.filePath !== filePath;
    // Like a commitCheck: nothing yields between this check and a local
    // commit, so an entry added to the legacy file after the read cannot be
    // archived without ever running. A forwarded commit yields after it.
    if (
      fromLegacy &&
      readRegularFileTextSyncIfExists(read.filePath) !== read.content
    ) {
      throw hooksFileChanged(read.filePath);
    }
    const outcome = await writeSettingsFile(
      filePath,
      JSON.stringify(hooks, null, 2),
      fromLegacy ? null : read.content
    );
    if (CONFLICTED[outcome]) throw hooksFileChanged(filePath);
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

  private loadMcp(): McpSettings | undefined {
    const filePath = path.join(this.folderPath, MCP_FILE_NAME);

    try {
      const content = readRegularFileTextSync(filePath);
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

      const newContent = stringifyDroid(droid.systemPrompt, droid.metadata);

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

  /**
   * All inputs to the synced hook set, including absent fallbacks that could
   * appear during discovery. settings.local.json stays on this machine.
   */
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
    const legacy = readConfigFileSync({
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
   * Load hooks from settings.local.json, the hooks file (hooks.json, or the
   * previous nested path while hooks.json is absent) and settings.json, in
   * that precedence order. Their entries are concatenated, except that an
   * event the hooks file defines replaces the same event in settings.json, so
   * `[]` there clears it. A replaced event that differs is reported.
   */
  private async loadHooks(): Promise<{
    files: SettingsHookFile[];
    issues: HookSettingsParseResult['issues'];
  }> {
    const sources = [
      {
        kind: SettingsHookFileKind.SettingsLocal,
        filePath: path.join(this.folderPath, SETTINGS_LOCAL_FILE_NAME),
      },
      {
        kind: SettingsHookFileKind.Hooks,
        filePath: await this.activeHooksFilePath(),
      },
      {
        kind: SettingsHookFileKind.Settings,
        filePath: path.join(this.folderPath, SETTINGS_FILE_NAME),
      },
    ];
    const results: Array<
      HookSettingsParseResult & {
        kind: SettingsHookFileKind;
        filePath: string;
      }
    > = sources.map(({ kind, filePath }) => ({
      kind,
      filePath,
      ...(kind === SettingsHookFileKind.Hooks
        ? this.loadHooksFromFile(filePath)
        : this.loadHooksFromSettingsFile(filePath)),
    }));
    const hooksFile = results.find(
      ({ kind }) => kind === SettingsHookFileKind.Hooks
    )?.hooks;
    const issues = results.flatMap((result) => result.issues);
    const files = results.flatMap(
      ({ kind, filePath, hooks }): SettingsHookFile[] => {
        if (!hooks) return [];
        if (kind !== SettingsHookFileKind.Settings) {
          return [{ kind, filePath, hooks }];
        }
        const shown = { ...hooks };
        const shadowed: HookSettings = {};
        for (const event of DroidHookEventSchema.options) {
          if (hooksFile?.[event] === undefined || hooks[event] === undefined) {
            continue;
          }
          shadowed[event] = hooks[event];
          delete shown[event];
          if (!isDeepStrictEqual(hooksFile[event], hooks[event])) {
            issues.push({
              source: filePath,
              jsonPath: `hooks.${event}`,
              message:
                'Shadowed by hooks.json in the same scope; these entries do not run',
              outcome: HookSettingsIssueOutcome.Ignored,
            });
          }
        }
        return [{ kind, filePath, hooks: shown, shadowed }];
      }
    );
    return { files, issues };
  }

  private loadHooksFromSettingsFile(filePath: string): HookSettingsParseResult {
    const none: HookSettingsParseResult = { hooks: undefined, issues: [] };

    try {
      const content = readRegularFileTextSync(filePath);
      const { value: parsed, error } = parseJsoncText(content);
      // The tolerant parse still recovers the keys around a syntax error.
      const raw = isObjectRecord(parsed) ? parsed.hooks : undefined;
      if (raw === undefined) return none;
      // The general settings error for this file is not shown where hook
      // issues are (exec), so hooks lost to it are reported here too.
      if (error) {
        return {
          hooks: undefined,
          issues: [
            {
              source: filePath,
              jsonPath: 'hooks',
              message: `Invalid JSON/JSONC at ${error}`,
              outcome: HookSettingsIssueOutcome.Ignored,
            },
          ],
        };
      }

      return parseHookSettings(raw, filePath, ['hooks']);
    } catch (error) {
      if (isMissingFileError(error, filePath)) return none;
      logWarn('Failed to load hooks from a settings file', {
        path: filePath,
        error,
      });
      return none;
    }
  }

  /**
   * The active hooks file as read once. A hooks write is fitted to this read
   * and commits only while the file still holds its bytes.
   */
  async readHooksFile(): Promise<HooksFileRead> {
    return this.loadHooksFromFile(await this.activeHooksFilePath());
  }

  private async activeHooksFilePath(): Promise<string> {
    const canonicalPath = path.join(this.folderPath, HOOKS_FILE_NAME);
    return (await fileExists(canonicalPath))
      ? canonicalPath
      : path.join(this.folderPath, LEGACY_HOOKS_DIR_NAME, HOOKS_FILE_NAME);
  }

  private loadHooksFromFile(filePath: string): HooksFileRead {
    let content: string;
    try {
      content = readRegularFileTextSync(filePath);
    } catch (error) {
      if (isMissingFileError(error, filePath)) {
        return { filePath, content: null, hooks: undefined, issues: [] };
      }
      logWarn('Failed to load hooks file', { path: filePath, error });
      // The issue refuses every hooks write, so no write is guarded on null.
      return {
        filePath,
        content: null,
        hooks: undefined,
        issues: [
          {
            source: filePath,
            jsonPath: '',
            message:
              error instanceof Error ? error.message : 'Could not read file',
            outcome: HookSettingsIssueOutcome.Ignored,
          },
        ],
      };
    }
    return { filePath, content, ...parseHookSettingsFile(content, filePath) };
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
export function hasPluginDeclarationsInSettingsFolder(
  folderPath: string,
  allowedFiles: string[]
): boolean {
  return FactorySettingsFolder.hasPluginDeclarations(folderPath, allowedFiles);
}
