import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import {
  CONFIG_SYNC_MAX_FILE_BYTES,
  CONFIG_SYNC_MAX_FILES,
  CONFIG_SYNC_MAX_ITEM_BYTES,
  ConfigItemCategory,
} from '@factory/common/api/config-sync';
import { MetaError } from '@factory/common/errors';
import { CommandSource, HookSettingsSchema } from '@factory/common/settings';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';

import {
  arePathsEqual,
  isPathEqualOrDescendant,
} from '../../../shell/src/path-comparison';
import { HOOKS_FILE_NAME } from '../constants';
import { ConfigSyncIdentity } from './ConfigSyncIdentity';
import {
  CONFIG_SYNC_MAX_CAPTURE_ENTRIES,
  CONFIG_SYNC_PLUGIN_REFERENCE_FILE,
} from './constants';
import { ConfigPreviewPurpose } from './enums';
import { ConfigSyncError } from './errors';
import {
  assertConfigDirectory,
  readConfigDirectorySync,
  readConfigFileSync,
} from './files';
import {
  ConfigPluginReferenceSchema,
  ConfigRuntimeMetadataSchema,
} from './schemas';
import {
  configPayload,
  configLocationPath,
  configPluginBindingPath,
  getConfigSyncFailure,
  parseConfigSnapshot,
} from './utils';
import {
  assertValidConfigItem,
  isConfigPayloadPath,
  isExcludedConfigPath,
} from './validation';

import type {
  ConfigCaptureInventory,
  ConfigCaptureIssue,
  ConfigCaptureResult,
  ConfigCaptureSelection,
  ConfigCaptureSource,
  ConfigIdentityLocation,
  ConfigRuntimeMetadata,
  ConfigDiscoveredSource,
  ConfigLocalCandidate,
} from './types';
import type {
  ConfigMetadata,
  ConfigPayloadFile,
  ConfigSnapshot,
} from '@factory/common/api/config-sync';

type ConfigCaptureOptions = Omit<
  ConfigCaptureInventory,
  'sources' | 'issues'
> & {
  source: ConfigCaptureSource;
  purpose?: ConfigPreviewPurpose;
};

/** Check filesystem-backed payload bytes at the final commit, without rereading synthesized metadata as a file. */
function assertConfigSourceUnchanged(
  source: ConfigCaptureSource,
  snapshot: ConfigSnapshot
): void {
  for (const expected of snapshot.files) {
    if (
      (source.category === ConfigItemCategory.Plugin &&
        expected.path === CONFIG_SYNC_PLUGIN_REFERENCE_FILE) ||
      (source.category === ConfigItemCategory.HookSet &&
        expected.path === HOOKS_FILE_NAME)
    )
      continue;
    const actual = readConfigFileSync({
      rootPath: source.rootPath,
      relativePath: expected.path,
      maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
    });
    if (
      !actual ||
      actual.bytes.toString('base64') !== expected.contentBase64 ||
      actual.isExecutable !== expected.isExecutable
    )
      throw new MetaError('Configuration source changed during reconciliation');
  }
}

function sourceFilePath(source: ConfigCaptureSource): string | undefined {
  switch (source.category) {
    case ConfigItemCategory.Skill:
      return source.skill.filePath;
    case ConfigItemCategory.Droid:
      return source.droid.filePath;
    case ConfigItemCategory.Command:
      return source.command.filePath;
    case ConfigItemCategory.Instructions:
      return source.filePath;
    case ConfigItemCategory.Plugin:
    case ConfigItemCategory.HookSet:
      return undefined;
    default:
      return assertNever(source);
  }
}

function isParentOwned(
  {
    source,
    installedPlugins,
    loadedSkills,
    skillDiscoveryRoots,
  }: ConfigCaptureOptions,
  candidate = sourceFilePath(source) ?? source.rootPath
): boolean {
  if (source.category === ConfigItemCategory.Plugin) return false;
  for (const root of skillDiscoveryRoots ?? []) {
    for (
      let directory = path.dirname(candidate);
      isPathEqualOrDescendant(directory, root) &&
      !arePathsEqual(directory, root);
      directory = path.dirname(directory)
    ) {
      // Discovery stops at SKILL.md. Nested files within the selected skill
      // belong to that skill, but a newly owning ancestor invalidates it.
      if (
        source.category === ConfigItemCategory.Skill &&
        isPathEqualOrDescendant(directory, source.rootPath)
      )
        continue;
      if (existsSync(path.join(directory, 'SKILL.md'))) return true;
    }
  }
  if (
    (source.category === ConfigItemCategory.Droid && source.droid.pluginId) ||
    (source.category === ConfigItemCategory.Command &&
      source.command.source === CommandSource.Plugin)
  ) {
    return true;
  }
  return (
    Object.values(installedPlugins.plugins).some((entries) =>
      entries.some((entry) =>
        isPathEqualOrDescendant(candidate, entry.installPath)
      )
    ) ||
    loadedSkills.some(
      (skill) =>
        !(
          source.category === ConfigItemCategory.Skill &&
          arePathsEqual(source.skill.filePath, skill.filePath)
        ) && isPathEqualOrDescendant(candidate, path.dirname(skill.filePath))
    )
  );
}

function pluginReferenceFile(
  source: Extract<ConfigCaptureSource, { category: ConfigItemCategory.Plugin }>
): ConfigPayloadFile {
  // The loader owns install selection. Never serialize the registry's local
  // path, timestamp, requested npm range, or auth-related source fields.
  const pinnedSource =
    source.source.source === 'npm'
      ? {
          source: source.source.source,
          package: source.source.package,
          version: source.entry.npm?.version,
          ...(source.source.registry
            ? { registry: source.source.registry }
            : {}),
        }
      : source.source;
  const parsed = ConfigPluginReferenceSchema.safeParse({
    pluginId: source.pluginId,
    source: pinnedSource,
    version: source.entry.version,
    ...(source.entry.externalCommit
      ? { externalCommit: source.entry.externalCommit }
      : {}),
    enabled: source.enabled,
  });
  if (!parsed.success) {
    throw new MetaError('Plugin sync requires an immutable installed source', {
      reason: 'unpinned_plugin',
    });
  }
  return configPayload(
    CONFIG_SYNC_PLUGIN_REFERENCE_FILE,
    Buffer.from(`${JSON.stringify(parsed.data, null, 2)}\n`)
  );
}

/** Skills publish their eligible folder; other item categories retain explicit attachments. */
function skillPublicationPaths(options: ConfigCaptureOptions): string[] {
  const files: string[] = [];
  const directories = [''];
  let remaining = CONFIG_SYNC_MAX_CAPTURE_ENTRIES;
  while (directories.length) {
    const relativeDirectory = directories.pop()!;
    const entries = readConfigDirectorySync({
      directory: path.join(options.source.rootPath, relativeDirectory),
      maxEntries: remaining,
    });
    remaining -= entries.length;
    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      if (
        isExcludedConfigPath(relativePath) ||
        isParentOwned(options, path.join(options.source.rootPath, relativePath))
      )
        continue;
      if (!isConfigPayloadPath(relativePath))
        throw new ConfigSyncError(
          'Configuration capture contains an unsafe path',
          ConfigSyncFailureReason.UnsafePath
        );
      if (entry.isDirectory()) {
        directories.push(relativePath);
      } else {
        if (!entry.isFile())
          throw new ConfigSyncError(
            'Configuration capture requires regular files and directories',
            ConfigSyncFailureReason.UnsafePath
          );
        files.push(relativePath);
        if (files.length > CONFIG_SYNC_MAX_FILES)
          throw new MetaError(
            'Configuration capture exceeds the file count limit'
          );
      }
    }
  }
  return files.sort();
}

/** Describe a loader-selected source without reading payloads. Parent-owned children are omitted. */
function describeConfigSource(
  options: ConfigCaptureOptions
): ConfigRuntimeMetadata | undefined {
  const { source } = options;
  if (isParentOwned(options)) return undefined;
  if (!path.isAbsolute(source.rootPath)) {
    throw new MetaError('Configuration capture requires an absolute root');
  }
  const filePath = sourceFilePath(source);
  let entrypoint: string;
  let name: string;
  if (source.category === ConfigItemCategory.Plugin) {
    entrypoint = CONFIG_SYNC_PLUGIN_REFERENCE_FILE;
    name = source.pluginId;
  } else if (source.category === ConfigItemCategory.HookSet) {
    entrypoint = HOOKS_FILE_NAME;
    name = 'hooks';
  } else {
    if (
      !filePath ||
      !path.isAbsolute(filePath) ||
      !isPathEqualOrDescendant(filePath, source.rootPath) ||
      (source.category === ConfigItemCategory.Skill &&
        !arePathsEqual(path.dirname(filePath), source.rootPath))
    ) {
      throw new MetaError('Configuration entrypoint is outside its item root');
    }
    entrypoint = path
      .relative(source.rootPath, filePath)
      .split(path.sep)
      .join('/');
    name =
      source.category === ConfigItemCategory.Skill
        ? source.skill.metadata.name
        : path.basename(filePath);
  }
  return { schemaVersion: 1, name, entrypoint };
}

/**
 * Capture exactly one loader-selected item and its explicit attachments.
 * No directory walk, environment expansion, install, or hook execution occurs.
 * Synthesized JSON uses stable schema order and indentation for line merging.
 */
async function captureConfigItem(
  options: ConfigCaptureOptions,
  retainedMetadata?: ConfigMetadata
): Promise<ConfigCaptureResult> {
  const metadata = describeConfigSource(options);
  if (!metadata) return { kind: 'parent-owned' };
  const { source } = options;
  const { entrypoint } = metadata;
  const files: ConfigPayloadFile[] = [];
  if (source.category === ConfigItemCategory.Plugin) {
    if (source.supportingFiles.length > 0) {
      throw new MetaError(
        'Plugin references cannot include standalone attachments'
      );
    }
    files.push(pluginReferenceFile(source));
  } else if (source.category === ConfigItemCategory.HookSet) {
    const hooks = HookSettingsSchema.safeParse(source.hooks);
    if (!hooks.success)
      throw new MetaError('Cannot capture invalid hook settings');
    files.push(
      configPayload(
        entrypoint,
        Buffer.from(`${JSON.stringify(hooks.data, null, 2)}\n`)
      )
    );
  }
  const paths = [
    ...(files.length ? [] : [entrypoint]),
    ...source.supportingFiles,
  ];
  if (paths.length + files.length > CONFIG_SYNC_MAX_FILES) {
    throw new MetaError('Configuration capture exceeds the file count limit');
  }
  let totalBytes = files.reduce((total, file) => total + file.byteLength, 0);
  for (const relativePath of paths) {
    if (!isConfigPayloadPath(relativePath)) {
      throw new MetaError('Configuration capture contains an excluded path');
    }
    if (isParentOwned(options, path.resolve(source.rootPath, relativePath)))
      throw new MetaError(
        'Configuration attachment belongs to another skill or plugin'
      );
    // Reconciliation records a missing approved attachment as a local deletion.
    // Publication still requires every file selected by its fresh folder scan.
    const allowMissing =
      source.category === ConfigItemCategory.Skill &&
      options.purpose !== ConfigPreviewPurpose.Publish &&
      relativePath !== entrypoint;
    const file = readConfigFileSync({
      rootPath: source.rootPath,
      relativePath,
      allowMissing,
      maxBytes: Math.min(
        CONFIG_SYNC_MAX_FILE_BYTES,
        CONFIG_SYNC_MAX_ITEM_BYTES - totalBytes
      ),
    });
    if (!file && allowMissing) continue;
    if (!file) throw new MetaError('Configuration capture file is missing');
    totalBytes += file.bytes.byteLength;
    files.push(configPayload(relativePath, file.bytes, file.isExecutable));
  }
  const snapshot = parseConfigSnapshot({
    metadata: {
      ...(retainedMetadata === undefined
        ? {}
        : ConfigRuntimeMetadataSchema.parse(retainedMetadata)),
      ...metadata,
    },
    files,
  });
  assertValidConfigItem(source.category, snapshot);
  return { kind: 'captured', snapshot };
}

function sourceLocation(source: ConfigCaptureSource): ConfigIdentityLocation {
  if (source.category === ConfigItemCategory.Skill)
    return { directory: source.rootPath };
  if (source.category === ConfigItemCategory.Plugin)
    return {
      directory: source.rootPath,
      bindingPath: configPluginBindingPath(source.pluginId),
    };
  return {
    directory: source.rootPath,
    bindingPath:
      source.category === ConfigItemCategory.HookSet
        ? HOOKS_FILE_NAME
        : path
            .relative(source.rootPath, sourceFilePath(source)!)
            .split(path.sep)
            .join('/'),
  };
}

function configSourceId(
  category: ConfigItemCategory,
  location: ConfigIdentityLocation
): string {
  return createHash('sha256')
    .update(canonicalJsonStringify({ category, location }))
    .digest('hex');
}

/** One discovery context owns selections and ownership policy, while payload reads stay live. */
export class ConfigCaptureScope {
  private readonly inventory: ConfigCaptureInventory;

  private readonly entries = new Map<string, ConfigCaptureSelection>();

  constructor(
    inventory: ConfigCaptureInventory,
    private readonly assertSourceCurrent?: (source: ConfigCaptureSource) => void
  ) {
    this.inventory = structuredClone(inventory);
    for (const source of this.inventory.sources) {
      const location = sourceLocation(source);
      const id = configSourceId(source.category, location);
      if (this.entries.has(id))
        throw new MetaError(
          'Configuration discovery contains duplicate sources'
        );
      this.entries.set(id, { sourceId: id, source, location });
    }
  }

  get selections(): readonly ConfigCaptureSelection[] {
    return structuredClone([...this.entries.values()]);
  }

  get issues(): readonly (ConfigCaptureIssue & { sourceId: string })[] {
    return structuredClone(this.inventory.issues).map((issue) => ({
      ...issue,
      sourceId: configSourceId(issue.category, issue.location),
    }));
  }

  /** Inspect identities and classify failures across this complete discovery scope. Never capture payloads here. */
  async inspect(): Promise<ConfigDiscoveredSource[]> {
    const identity = new ConfigSyncIdentity();
    const result: ConfigDiscoveredSource[] = [];
    for (const selection of this.selections) {
      const { source, sourceId, location } = selection;
      const candidate: ConfigLocalCandidate = {
        sourceId,
        name:
          source.category === ConfigItemCategory.Plugin
            ? source.pluginId
            : source.category === ConfigItemCategory.Skill
              ? source.skill.metadata.name
              : path.basename(location.bindingPath ?? location.directory),
        category: source.category,
        filePath: configLocationPath(location),
      };
      try {
        const metadata = this.describe(sourceId);
        if (!metadata) continue;
        candidate.name = metadata.name;
        await assertConfigDirectory(location.directory);
        const binding = await identity.read(location, source.category);
        if (binding) candidate.itemId = binding.itemId;
      } catch (error) {
        const failure = getConfigSyncFailure(error);
        logWarn('Configuration source is unavailable for publication', {
          reason: failure.reason,
          statusCode: failure.statusCode,
          phase: 'discovery',
        });
        candidate.skipReason =
          failure.reason === ConfigSyncFailureReason.UnsafePath
            ? 'Symlinks, non-regular files, and files above sync limits are not supported for publishing. This item stays local.'
            : failure.message;
      }
      result.push({ capture: this, selection, location, candidate });
    }
    const duplicates = identity.findDuplicates(
      result.flatMap(({ candidate, location }) =>
        candidate.itemId
          ? [
              {
                location,
                identity: {
                  itemId: candidate.itemId,
                  category: candidate.category,
                },
              },
            ]
          : []
      )
    );
    return result.map((entry) => ({
      ...entry,
      candidate: {
        ...entry.candidate,
        ...(duplicates.some((group) => {
          const [first] = group;
          return (
            first !== undefined &&
            first.identity.itemId === entry.candidate.itemId
          );
        })
          ? { issue: 'duplicate-id' as const }
          : {}),
      },
    }));
  }

  describe(sourceId: string): ConfigRuntimeMetadata | undefined {
    return describeConfigSource(this.options(sourceId));
  }

  /** Final publication check, including the complete eligible skill file set. */
  assertUnchanged(sourceId: string, snapshot: ConfigSnapshot): void {
    const options = this.options(sourceId);
    this.assertSourceCurrent?.(options.source);
    if (
      snapshot.files.some((file) =>
        isParentOwned(options, path.resolve(options.source.rootPath, file.path))
      )
    )
      throw new MetaError('Configuration belongs to another skill or plugin');
    assertConfigSourceUnchanged(options.source, snapshot);
    if (
      options.source.category === ConfigItemCategory.Skill &&
      canonicalJsonStringify(skillPublicationPaths(options)) !==
        canonicalJsonStringify(snapshot.files.map((file) => file.path).sort())
    )
      throw new MetaError('Configuration file selection changed after preview');
  }

  private options(sourceId: string): ConfigCaptureOptions {
    const selection = this.entries.get(sourceId);
    if (!selection)
      throw new MetaError(
        'Configuration selection does not belong to this capture scope'
      );
    return {
      source: selection.source,
      installedPlugins: this.inventory.installedPlugins,
      loadedSkills: this.inventory.loadedSkills,
      skillDiscoveryRoots: this.inventory.skillDiscoveryRoots,
    };
  }

  async capture(
    sourceId: string,
    supportingFiles?: readonly string[],
    retainedMetadata?: ConfigMetadata,
    purpose?: ConfigPreviewPurpose
  ): Promise<ConfigCaptureResult> {
    const options = this.options(sourceId);
    let selectedFiles = supportingFiles ?? [];
    if (
      purpose === ConfigPreviewPurpose.Publish &&
      options.source.category === ConfigItemCategory.Skill
    ) {
      const metadata = describeConfigSource(options);
      if (!metadata) return { kind: 'parent-owned' };
      selectedFiles = skillPublicationPaths(options).filter(
        (filePath) => filePath !== metadata.entrypoint
      );
    }
    return await captureConfigItem(
      {
        ...options,
        purpose,
        source: { ...options.source, supportingFiles: selectedFiles },
      },
      retainedMetadata
    );
  }
}
