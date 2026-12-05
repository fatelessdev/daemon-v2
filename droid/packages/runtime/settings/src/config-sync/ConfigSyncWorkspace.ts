import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileSync as writeFileAtomicSync } from 'atomically';

import {
  CONFIG_SYNC_MAX_FILE_BYTES,
  ConfigItemCategory,
} from '@factory/common/api/config-sync';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { MetaError } from '@factory/logging/errors';
import { assertNever, getErrorCode } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';

import { arePathsEqual } from '../../../shell/src/path-comparison';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';
import { FactorySettingsFolder } from '../FactorySettingsFolder';
import { ConfigSyncIdentity } from './ConfigSyncIdentity';
import { ConfigSyncState } from './ConfigSyncState';
import {
  CONFIG_SYNC_MAX_BASE_BYTES,
  CONFIG_SYNC_MAX_FOLLOWS_BYTES,
  CONFIG_SYNC_PLUGIN_REFERENCE_FILE,
} from './constants';
import { ConfigImportBlockCause } from './enums';
import { ConfigImportBlockedError, ConfigSyncError } from './errors';
import {
  assertConfigDirectory,
  createConfigDirectory,
  parseConfigDocument,
  readConfigFileSync,
  serializeConfigDocument,
  statConfigFileIfPresent,
  withConfigFileLock,
  writeConfigFile,
} from './files';
import {
  ConfigFollowSchema,
  ConfigFollowsReadSchema,
  ConfigPendingInstallationSchema,
  ConfigRuntimeMetadataSchema,
  ConfigPluginReferenceSchema,
} from './schemas';
import {
  configLocationPath,
  configPayload,
  equalConfigFiles,
  equalConfigStates,
  parseConfigSnapshot,
  configPluginBindingPath,
} from './utils';
import { assertValidConfigItem } from './validation';

import type {
  ConfigBaseRecord,
  ConfigCommitGuard,
  ConfigFollow,
  ConfigInstallation,
  ConfigItemState,
  ConfigMergeBase,
  ConfigWorkspaceScope,
  ConfigWorkspaceObservation,
  ConfigInstallPlan,
  ConfigWorkingCopy,
  ConfigIdentity,
  ConfigIdentityLocation,
  ConfigPluginReference,
  ConfigObservedFollow,
  ConfigObservedSource,
  ConfigObservedItem,
  ConfigPendingActivation,
  ConfigWorkspaceInstallation,
} from './types';
import type { ConfigPayloadFile } from '@factory/common/api/config-sync';

type ConfigSubscriptions = ReturnType<typeof ConfigFollowsReadSchema.parse> & {
  items: ConfigFollow[];
};

/** Account-scoped follows and merge bases. Payloads live in ordinary configuration folders. */
export class ConfigSyncWorkspace {
  readonly directory: string;

  private readonly bases: ConfigSyncState;

  private readonly observations = new WeakMap<
    ConfigWorkspaceObservation,
    ConfigWorkspaceObservation
  >();

  private readonly plans = new WeakMap<
    ConfigInstallPlan,
    {
      observed: Pick<
        ConfigWorkspaceObservation,
        'item' | 'record' | 'current' | 'directory'
      >;
      remote: ConfigMergeBase;
      working: ConfigWorkingCopy;
      pendingActivation?: ConfigBaseRecord['pendingActivation'];
    }
  >();

  private readonly sourceBases: ConfigSyncState;

  private subscriptionsCache?: {
    bytes: Buffer | undefined;
    document: ConfigSubscriptions;
  };

  private readonly followedObservations = new WeakMap<
    ConfigWorkspaceObservation,
    ConfigObservedFollow
  >();

  private readonly followedSources = new WeakMap<
    ConfigWorkspaceObservation,
    ConfigObservedSource
  >();

  private readonly activations = new WeakMap<
    ConfigInstallPlan,
    ConfigPendingActivation
  >();

  constructor(
    root: string,
    private readonly scope: ConfigWorkspaceScope
  ) {
    if (scope.level !== 'user')
      throw new ConfigSyncError(
        'Cloud configuration sync supports user-level configurations only',
        ConfigSyncFailureReason.InvalidInput
      );
    if (!path.isAbsolute(root) || !path.isAbsolute(scope.cwd))
      throw new MetaError('Configuration workspace requires absolute paths');
    const authority = new URL(scope.authority);
    if (
      authority.username ||
      authority.password ||
      authority.search ||
      authority.hash ||
      !['http:', 'https:'].includes(authority.protocol)
    )
      throw new MetaError('Invalid configuration workspace authority');
    this.scope = {
      ...scope,
      authority: authority.toString().replace(/\/$/, ''),
      cwd: path.resolve(scope.cwd),
    };
    const key = createHash('sha256')
      .update(
        canonicalJsonStringify({
          ...this.scope,
          cwd: undefined,
        })
      )
      .digest('hex');
    this.directory = path.join(root, key);
    this.bases = new ConfigSyncState(path.join(this.directory, 'bases'));
    this.sourceBases = new ConfigSyncState(
      path.join(this.directory, 'source-bases')
    );
  }

  async initialize(guard?: ConfigCommitGuard): Promise<void> {
    await createConfigDirectory(this.directory, guard?.signal);
  }

  private installation(item: ConfigFollow): ConfigInstallation {
    return {
      authority: this.scope.authority,
      organizationId: this.scope.organizationId,
      actorId: this.scope.actorId,
      actorKind: this.scope.actorKind,
      itemId: item.itemId,
      category: item.category,
      location: path.join(this.directory, item.itemId),
    };
  }

  private async subscriptions(guard?: ConfigCommitGuard) {
    await this.initialize(guard);
    const file = readConfigFileSync({
      rootPath: this.directory,
      relativePath: 'follows.json',
      maxBytes: CONFIG_SYNC_MAX_FOLLOWS_BYTES,
      allowMissing: true,
    });
    return this.parseSubscriptions(file?.bytes);
  }

  /** Cache parsing, never the disk read or its path/descriptor checks. */
  private parseSubscriptions(bytes: Buffer | undefined): ConfigSubscriptions {
    const cached = this.subscriptionsCache;
    if (
      cached &&
      (bytes === undefined
        ? cached.bytes === undefined
        : cached.bytes?.equals(bytes))
    )
      return structuredClone(cached.document);
    if (
      bytes &&
      parseConfigDocument(
        bytes,
        ConfigFollowsReadSchema.pick({ schemaVersion: true })
      ).schemaVersion !== 1
    )
      throw new ConfigSyncError(
        'Configuration subscriptions require a newer Droid version',
        ConfigSyncFailureReason.UpgradeRequired
      );
    const document = bytes
      ? parseConfigDocument(bytes, ConfigFollowsReadSchema)
      : { schemaVersion: 1, items: [] };
    if (
      new Set(document.items.map((item) => item.itemId)).size !==
      document.items.length
    )
      throw new ConfigSyncError(
        'Configuration subscriptions contain duplicate identities',
        ConfigSyncFailureReason.InvalidRecord
      );
    const items = document.items.map((item) => {
      const category = ConfigFollowSchema.shape.category.safeParse(
        item.category
      );
      if (!category.success)
        throw new ConfigSyncError(
          'Configuration subscriptions require a newer Droid version',
          ConfigSyncFailureReason.UpgradeRequired
        );
      return { ...item, category: category.data };
    });
    const parsed = { ...document, items };
    this.subscriptionsCache = { bytes, document: parsed };
    return structuredClone(parsed);
  }

  async list(guard?: ConfigCommitGuard): Promise<ConfigFollow[]> {
    return (await this.subscriptions(guard)).items;
  }

  private async updateFollows(
    update: (items: ConfigFollow[]) => ConfigFollow[],
    guard: ConfigCommitGuard
  ): Promise<ConfigFollow[]> {
    await this.initialize();
    const file = path.join(this.directory, 'follows.json');
    return await withConfigFileLock(
      file,
      async () => {
        const before = await this.subscriptions();
        const items = update(before.items);
        if (
          canonicalJsonStringify(items) === canonicalJsonStringify(before.items)
        )
          return items;
        const content = serializeConfigDocument(
          { ...before, items },
          CONFIG_SYNC_MAX_FOLLOWS_BYTES
        );
        await guard.beforeCommit();
        if (
          canonicalJsonStringify(await this.subscriptions()) !==
          canonicalJsonStringify(before)
        )
          throw new MetaError('Configuration subscriptions changed');
        await writeConfigFile(file, content, guard.assertCanCommit);
        return items;
      },
      guard.signal
    );
  }

  /** Catalog discovery adds tracking without replacing explicit pins or source bindings. */
  async followMissing(
    items: ConfigFollow[],
    guard: ConfigCommitGuard
  ): Promise<ConfigFollow[]> {
    const parsed = items.map((item) => ConfigFollowSchema.parse(item));
    return await this.updateFollows((current) => {
      const known = new Set(current.map((item) => item.itemId));
      const missing = parsed.filter((item) => {
        if (known.has(item.itemId)) return false;
        known.add(item.itemId);
        return true;
      });
      return [...current, ...missing];
    }, guard);
  }

  /** Unfollow is local and leaves installed files alone, like ordinary local configuration. */
  async follow(
    item: ConfigFollow,
    enabled: boolean,
    guard: ConfigCommitGuard
  ): Promise<void> {
    const parsed = ConfigFollowSchema.parse(item);
    await this.updateFollows((current) => {
      const existing = current.find((entry) => entry.itemId === parsed.itemId);
      if (existing && existing.category !== parsed.category)
        throw new MetaError('A configuration identity cannot change category');
      const items = current.filter((entry) => entry.itemId !== parsed.itemId);
      if (enabled)
        items.push({
          ...existing,
          ...parsed,
          pin: parsed.pin,
          source:
            parsed.source === undefined
              ? undefined
              : { ...existing?.source, ...parsed.source },
        });
      return items;
    }, guard);
  }

  async load(
    item: ConfigFollow,
    guard?: ConfigCommitGuard
  ): Promise<ConfigBaseRecord | undefined> {
    await this.initialize(guard);
    return await this.bases.load(this.installation(item), guard);
  }

  private reusableInstall(
    record: ConfigBaseRecord | undefined,
    directory: string
  ): boolean {
    const working = record?.working;
    return (
      !!working &&
      !working.isDeleted &&
      !record?.pendingActivation &&
      arePathsEqual(working.directory, directory)
    );
  }

  private skillDirectory(root: string, name: string): string | undefined {
    return /^[a-z0-9-]+$/.test(name)
      ? path.join(root, 'skills', name)
      : undefined;
  }

  /** Independent default skill directories can share a cohort; existing copies need an installation record. */
  async parallelSkillDirectory({
    item,
    state,
    configRoot,
  }: {
    item: ConfigFollow;
    state: ConfigItemState;
    configRoot: string;
  }): Promise<string | undefined> {
    if (
      item.category !== ConfigItemCategory.Skill ||
      item.source ||
      state.isDeleted ||
      !path.isAbsolute(configRoot)
    )
      return undefined;
    const metadata = ConfigRuntimeMetadataSchema.safeParse(
      state.snapshot.metadata
    );
    if (!metadata.success) return undefined;
    const directory = this.skillDirectory(configRoot, metadata.data.name);
    if (!directory) return undefined;
    await assertConfigDirectory(directory, true);
    const record = await this.load(item);
    const existing = await fs.promises
      .lstat(directory)
      .catch((error: unknown) => {
        if (getErrorCode(error) === 'ENOENT') return undefined;
        throw error;
      });
    if (existing || record) {
      if (!existing?.isDirectory() || !this.reusableInstall(record, directory))
        return undefined;
    }
    const pending = readConfigFileSync({
      rootPath: this.directory,
      relativePath: `${item.itemId}.pending.json`,
      maxBytes: CONFIG_SYNC_MAX_BASE_BYTES,
      allowMissing: true,
    });
    return pending ? undefined : directory;
  }

  /** A classification made before admission cannot redirect a concurrent writer. */
  assertParallelSkillPlan(plan: ConfigInstallPlan, directory: string): void {
    const selected = this.plans.get(plan);
    const record = selected?.observed.record;
    const observedMatches = record
      ? this.reusableInstall(record, directory) &&
        selected?.observed.current !== undefined
      : selected?.observed.current === undefined;
    const destination =
      selected?.working.kind === 'files'
        ? selected.working.directory
        : selected?.observed.directory;
    if (
      !selected ||
      selected.observed.item.category !== ConfigItemCategory.Skill ||
      selected.observed.item.source ||
      !observedMatches ||
      selected.pendingActivation ||
      destination === undefined ||
      !arePathsEqual(destination, directory) ||
      readConfigFileSync({
        rootPath: this.directory,
        relativePath: `${plan.itemId}.pending.json`,
        maxBytes: CONFIG_SYNC_MAX_BASE_BYTES,
        allowMissing: true,
      })
    )
      throw new ConfigSyncError(
        'Configuration installation changed before concurrent work',
        ConfigSyncFailureReason.LocalChanged
      );
  }

  private recordHash(record: ConfigBaseRecord | undefined): string {
    return createHash('sha256')
      .update(canonicalJsonStringify(record) ?? 'null')
      .digest('hex');
  }

  private pendingInstallation(
    item: ConfigFollow,
    record: ConfigBaseRecord | undefined
  ) {
    const file = readConfigFileSync({
      rootPath: this.directory,
      relativePath: `${item.itemId}.pending.json`,
      maxBytes: CONFIG_SYNC_MAX_BASE_BYTES,
      allowMissing: true,
    });
    if (!file) return undefined;
    if (
      parseConfigDocument(
        file.bytes,
        ConfigPendingInstallationSchema.pick({ schemaVersion: true })
      ).schemaVersion !== 1
    )
      throw new ConfigSyncError(
        'Interrupted configuration installation requires a newer Droid version',
        ConfigSyncFailureReason.UpgradeRequired
      );
    const pending = parseConfigDocument(
      file.bytes,
      ConfigPendingInstallationSchema
    );
    return pending.recordHash === this.recordHash(record) ? pending : undefined;
  }

  private recoveredFiles(
    directory: string,
    manifest: readonly Pick<
      ConfigPayloadFile,
      'path' | 'contentHash' | 'isExecutable'
    >[]
  ): ConfigPayloadFile[] {
    const files: ConfigPayloadFile[] = [];
    for (const file of manifest) {
      const current = readConfigFileSync({
        rootPath: directory,
        relativePath: file.path,
        maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
        allowMissing: true,
      });
      if (!current) continue;
      const payload = configPayload(
        file.path,
        current.bytes,
        current.isExecutable
      );
      if (
        payload.contentHash !== file.contentHash ||
        payload.isExecutable !== file.isExecutable
      )
        throw new ConfigSyncError(
          'An interrupted installation file changed; review it before retrying',
          ConfigSyncFailureReason.LocalChanged
        );
      files.push(payload);
    }
    return files;
  }

  private sourceInstallation(
    item: ConfigFollow,
    location: ConfigIdentityLocation
  ): ConfigInstallation {
    return {
      ...this.installation(item),
      location: configLocationPath(location),
    };
  }

  /** Load a source publication checkpoint without exposing its storage directory or record construction. */
  async loadSource(
    item: ConfigFollow,
    location: ConfigIdentityLocation
  ): Promise<ConfigBaseRecord | undefined> {
    await this.initialize();
    return await this.sourceBases.load(this.sourceInstallation(item, location));
  }

  /** Record publication only after the caller has verified that these bytes remain installed. */
  async acknowledgeSourcePublication(options: {
    item: ConfigFollow;
    location: ConfigIdentityLocation;
    remote: ConfigMergeBase;
    expectedRevision: string | undefined;
    guard: ConfigCommitGuard;
  }): Promise<void> {
    await this.initialize(options.guard);
    await this.sourceBases.recordCheckpoint({
      installation: this.sourceInstallation(options.item, options.location),
      remote: options.remote,
      expectedRevision: options.expectedRevision,
      guard: options.guard,
    });
  }

  /** Keep subscription and installed-byte checks beside the state they protect. */
  async assertInstalled(
    item: ConfigFollow,
    state: ConfigItemState
  ): Promise<void> {
    const followed = (await this.list()).find(
      (entry) => entry.itemId === item.itemId
    );
    const record = await this.load(item);
    if (
      canonicalJsonStringify(followed) !== canonicalJsonStringify(item) ||
      !record ||
      !equalConfigStates(await this.capture(item, record), state)
    )
      throw new ConfigSyncError(
        'Configuration selection changed during installation',
        ConfigSyncFailureReason.LocalChanged
      );
  }

  /** Read current bytes, not hashes from a saved session. Edits remain local until Publish. */
  async capture(
    item: ConfigFollow,
    record: ConfigBaseRecord
  ): Promise<ConfigItemState> {
    const working = record.working;
    if (!working)
      throw new MetaError('Configuration has no installed local files');
    if (working.isDeleted) return { isDeleted: true };
    const files = [];
    for (const file of working.manifest) {
      const captured = readConfigFileSync({
        rootPath: working.directory,
        relativePath: file.path,
        maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
        allowMissing: true,
      });
      if (!captured) continue;
      files.push(
        configPayload(file.path, captured.bytes, captured.isExecutable)
      );
    }
    const pending = this.pendingInstallation(item, record);
    if (pending?.directory === working.directory)
      files.push(
        ...this.recoveredFiles(
          working.directory,
          pending.manifest.filter(
            (file) =>
              !working.manifest.some((tracked) => tracked.path === file.path)
          )
        )
      );
    // Missing tracked files are local edits. Reconciliation reports an invalid
    // remaining item as a conflict; activation and publication still validate it.
    return files.length === 0
      ? { isDeleted: true }
      : {
          isDeleted: false,
          snapshot: parseConfigSnapshot({ metadata: working.metadata, files }),
        };
  }

  /** Inspect every payload target before reporting a user-resolvable refusal. */
  private admitInitialImport(
    identities: ConfigSyncIdentity,
    location: ConfigIdentityLocation,
    entrypoint: string,
    paths: readonly string[],
    identity: ConfigIdentity
  ): ConfigIdentity | undefined {
    const { incompatible, owner, bindingAt, canRelink, previousPath } =
      identities.readImportBindings(location, identity);
    let owned =
      owner &&
      (owner.itemId !== identity.itemId || owner.category !== identity.category)
        ? entrypoint
        : undefined;
    let occupied: string | undefined;
    for (const relative of paths) {
      const file = statConfigFileIfPresent(location.directory, relative);
      if (file) occupied ??= relative;
      if (owned || incompatible) continue;
      const binding = bindingAt(relative);
      if (!binding || binding.itemId === identity.itemId) continue;
      if (relative === location.bindingPath || binding.path === relative) {
        // A loose entrypoint reserves its portable marker key even without a file.
        owned = relative;
      } else if (file) {
        // Attachments do not claim marker keys; an alias must name the same file.
        const bound = statConfigFileIfPresent(location.directory, binding.path);
        if (
          bound &&
          file.ino !== 0 &&
          file.dev === bound.dev &&
          file.ino === bound.ino
        )
          owned = relative;
      }
    }
    if (owned !== undefined)
      throw new ConfigImportBlockedError(
        ConfigImportBlockCause.OtherOwner,
        path.join(location.directory, owned)
      );
    if (incompatible)
      throw new ConfigImportBlockedError(
        ConfigImportBlockCause.FolderLayout,
        location.directory
      );
    if (previousPath !== undefined)
      throw new ConfigImportBlockedError(
        ConfigImportBlockCause.SameItemBinding,
        path.join(location.directory, previousPath)
      );
    if (!canRelink)
      throw new ConfigImportBlockedError(
        ConfigImportBlockCause.MarkerRejected,
        location.directory
      );
    if (occupied !== undefined)
      throw new ConfigImportBlockedError(
        ConfigImportBlockCause.OccupiedFile,
        path.join(location.directory, occupied)
      );
    return owner;
  }

  private assertFiles(
    directory: string,
    expected: readonly ConfigPayloadFile[],
    paths: readonly string[]
  ): void {
    for (const relativePath of paths) {
      const before = expected.find((file) => file.path === relativePath);
      // Parent directories are created before this check, but new files must still be absent.
      const actual = readConfigFileSync({
        rootPath: directory,
        relativePath,
        maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
        allowMissing: true,
      });
      if (
        before
          ? !actual ||
            actual.bytes.toString('base64') !== before.contentBase64 ||
            actual.isExecutable !== before.isExecutable
          : actual !== undefined
      ) {
        throw new ConfigSyncError(
          'Configuration changed before writing; refresh and review again',
          ConfigSyncFailureReason.LocalChanged
        );
      }
    }
  }

  /** Observe the checkpoint and the bytes it tracks as one value, before reconciliation. */
  async observe(item: ConfigFollow): Promise<ConfigWorkspaceObservation> {
    const record = await this.load(item);
    let observed: ConfigWorkspaceObservation;
    if (!record)
      observed = {
        kind: 'never-installed',
        item,
        record: undefined,
        current: undefined,
        directory: undefined,
      };
    else {
      const current = await this.capture(item, record);
      const directory =
        record.working && !record.working.isDeleted
          ? record.working.directory
          : undefined;
      if (current.isDeleted)
        observed = { kind: 'deleted', item, record, current, directory };
      else {
        if (!directory)
          throw new MetaError('Installed configuration has no directory');
        observed = { kind: 'installed', item, record, current, directory };
      }
    }
    const result = structuredClone(observed);
    this.observations.set(result, { ...observed, item: structuredClone(item) });
    return result;
  }

  async observeFollowed(
    item: ConfigFollow,
    source: (
      installation: ConfigWorkspaceObservation
    ) => Promise<ConfigObservedSource | undefined>
  ): Promise<ConfigObservedFollow> {
    const installation = await this.observe(item);
    const live =
      installation.kind === 'deleted' || installation.record?.pendingActivation
        ? undefined
        : await source(installation);
    const capturedSource =
      live && item.source
        ? {
            target: item.source,
            filePath: path.join(
              live.location.directory,
              ConfigRuntimeMetadataSchema.parse(live.state.snapshot.metadata)
                .entrypoint
            ),
            snapshot: live.state.snapshot,
          }
        : undefined;
    const observed: ConfigObservedFollow =
      installation.kind === 'deleted'
        ? {
            kind: 'deleted',
            item,
            installation,
            state: installation.current,
            base: installation.record,
            source: undefined,
          }
        : installation.kind === 'installed'
          ? {
              kind: 'installed',
              item,
              installation,
              state: live?.state ?? installation.current,
              base: installation.record,
              source: capturedSource,
            }
          : {
              kind: 'never-installed',
              item,
              installation,
              state: live?.state,
              base: live?.base,
              source: capturedSource,
            };
    const result = structuredClone(observed);
    const captured = this.observations.get(installation);
    if (!captured)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    this.observations.set(result.installation, captured);
    const stored = structuredClone(observed);
    this.observations.set(stored.installation, captured);
    this.followedObservations.set(result.installation, stored);
    if (live)
      this.followedSources.set(result.installation, structuredClone(live));
    return result;
  }

  /** Match discovery to this workspace's captured installation, never by UUID alone. */
  matchesInstalledSource(
    observation: ConfigWorkspaceObservation,
    location: ConfigIdentityLocation
  ): boolean {
    const observed = this.observations.get(observation);
    if (!observed)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    const working = observed.record?.working;
    if (
      !working ||
      working.isDeleted ||
      !observed.current ||
      observed.current.isDeleted
    )
      return false;
    if (observed.item.category === ConfigItemCategory.Plugin) {
      const file = observed.current.snapshot.files.find(
        (entry) => entry.path === CONFIG_SYNC_PLUGIN_REFERENCE_FILE
      );
      if (!file) return false;
      const reference = parseConfigDocument(
        Buffer.from(file.contentBase64, 'base64'),
        ConfigPluginReferenceSchema
      );
      return (
        arePathsEqual(
          working.directory,
          path.join(
            location.directory,
            'plugins',
            'config-items',
            observed.item.itemId
          )
        ) &&
        location.bindingPath === configPluginBindingPath(reference.pluginId)
      );
    }
    const bindingPath =
      observed.item.category === ConfigItemCategory.Skill
        ? undefined
        : working.metadata.entrypoint;
    return (
      arePathsEqual(working.directory, location.directory) &&
      location.bindingPath === bindingPath
    );
  }

  /** Recheck the owned follow selection and tracked bytes at the final publication boundary. */
  assertObservationUnchanged(observation: ConfigWorkspaceObservation): void {
    const observed = this.observations.get(observation);
    if (!observed)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    const followed = this.followedObservations.get(observation);
    if (followed) {
      const file = readConfigFileSync({
        rootPath: this.directory,
        relativePath: 'follows.json',
        maxBytes: CONFIG_SYNC_MAX_FOLLOWS_BYTES,
        allowMissing: true,
      });
      const document = this.parseSubscriptions(file?.bytes);
      const current =
        document?.schemaVersion === 1
          ? document.items.filter(
              (entry) => entry.itemId === followed.item.itemId
            )
          : [];
      if (
        current.length !== 1 ||
        canonicalJsonStringify(current[0]) !==
          canonicalJsonStringify(followed.item)
      )
        throw new ConfigSyncError(
          'Configuration subscription changed during reconciliation',
          ConfigSyncFailureReason.LocalChanged
        );
    }
    const working = observed.record?.working;
    if (working && !working.isDeleted) {
      const files =
        observed.current && !observed.current.isDeleted
          ? observed.current.snapshot.files
          : [];
      this.assertFiles(working.directory, files, [
        ...new Set([...working.manifest, ...files].map((file) => file.path)),
      ]);
    }
  }

  /** True proves a durable checkpoint write; an ineligible observation never implies success. */
  async acknowledgeObservation(
    observed: ConfigObservedItem,
    remote: ConfigMergeBase,
    guard: ConfigCommitGuard
  ): Promise<boolean> {
    if (!observed.state || !equalConfigStates(observed.state, remote.state))
      return false;
    const source =
      observed.kind === 'source'
        ? observed
        : observed.kind === 'never-installed'
          ? this.followedSources.get(observed.installation)
          : undefined;
    if (source) {
      await this.acknowledgeSourcePublication({
        item: source.item,
        location: source.location,
        remote,
        expectedRevision: source.base?.revision,
        guard,
      });
      return true;
    }
    if (observed.kind !== 'source' && observed.installation.current) {
      await this.acknowledgePublished({
        observation: observed.installation,
        remote,
        guard,
      });
      return true;
    }
    return false;
  }

  /** Pair a captured working copy with the selected remote revision and intended local files. */
  planInstall(
    observation: ConfigWorkspaceObservation,
    update: { remote: ConfigMergeBase; working: ConfigWorkingCopy }
  ): ConfigInstallPlan {
    const observed = this.observations.get(observation);
    if (!observed)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    if (update.working.kind === 'files') {
      if (
        !path.isAbsolute(update.working.directory) ||
        (observed.directory && observed.directory !== update.working.directory)
      )
        throw new MetaError(
          'Configuration destination does not match its observation'
        );
      assertValidConfigItem(observed.item.category, update.working.snapshot);
    }
    const plan = { itemId: observed.item.itemId };
    this.plans.set(
      plan,
      structuredClone({
        observed,
        ...update,
        pendingActivation: observed.record?.pendingActivation,
      })
    );
    return plan;
  }

  async acknowledgePublished(options: {
    observation: ConfigWorkspaceObservation;
    remote: ConfigMergeBase;
    guard: ConfigCommitGuard;
  }): Promise<void> {
    const { remote, guard } = options;
    const observed = this.observations.get(options.observation);
    if (!observed)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    const { item, record: expectedRecord, directory, current } = observed;
    if (!expectedRecord || !current)
      throw new MetaError('Configuration has not been installed');
    const reviewedState =
      this.followedObservations.get(options.observation)?.state ?? current;
    // Skill publication can approve new physical files. Synthesized settings
    // must keep the existing manifest of bytes actually installed on disk.
    const workingState =
      item.category === ConfigItemCategory.Skill ? reviewedState : current;
    if (!equalConfigStates(reviewedState, remote.state))
      throw new MetaError(
        'Published configuration differs from its observation'
      );
    if (!remote.state.isDeleted && !directory)
      throw new MetaError('Published configuration has no installed directory');
    await waitForCloudOperation(guard.beforeCommit(), guard.signal);
    if (
      canonicalJsonStringify(
        await waitForCloudOperation(this.load(item, guard), guard.signal)
      ) !== canonicalJsonStringify(expectedRecord)
    )
      throw new MetaError('Configuration base changed while publishing');
    if (
      !equalConfigStates(
        await waitForCloudOperation(
          this.capture(item, expectedRecord),
          guard.signal
        ),
        current
      )
    )
      throw new MetaError('Local files changed while publishing');
    const assertInstalled = () => {
      const working = expectedRecord.working;
      if (working && !working.isDeleted) {
        const files = current.isDeleted ? [] : current.snapshot.files;
        this.assertFiles(working.directory, files, [
          ...new Set([...working.manifest, ...files].map((file) => file.path)),
        ]);
      }
      guard.assertCanCommit();
    };
    await this.bases.recordInstallation({
      installation: expectedRecord.installation,
      remote,
      working:
        workingState.isDeleted || !directory
          ? { kind: 'deleted' }
          : {
              kind: 'files',
              snapshot: workingState.snapshot,
              directory,
            },
      expectedRevision: expectedRecord.revision,
      pendingActivation: expectedRecord.pendingActivation,
      guard: { ...guard, assertCanCommit: assertInstalled },
    });
  }

  /**
   * Apply an item to normal local files. Each replacement is atomic, not a
   * transaction over the whole directory. On interruption the old merge base
   * remains, so another Pull must reconcile rather than assume success.
   * Returns false only when the complete installation is verified unchanged.
   */
  async apply(
    plan: ConfigInstallPlan,
    guard: ConfigCommitGuard
  ): Promise<boolean> {
    const selected = this.plans.get(plan);
    if (!selected)
      throw new MetaError('Configuration plan belongs to another workspace');
    this.plans.delete(plan);
    const { observed, remote, working, pendingActivation } = selected;
    const { item, record: expectedRecord, current: expectedLocal } = observed;
    const directory =
      working.kind === 'files' ? working.directory : observed.directory;
    const state: ConfigItemState =
      working.kind === 'deleted'
        ? { isDeleted: true }
        : { isDeleted: false, snapshot: working.snapshot };
    const installed = expectedRecord?.working;
    if (
      working.kind === 'files' &&
      installed &&
      !installed.isDeleted &&
      !pendingActivation &&
      !expectedRecord.pendingActivation &&
      expectedRecord.revision === remote.revision &&
      working.directory === installed.directory &&
      expectedLocal &&
      equalConfigStates(expectedLocal, state) &&
      equalConfigStates(expectedRecord.state, remote.state) &&
      equalConfigStates(state, remote.state) &&
      canonicalJsonStringify(installed.metadata) ===
        canonicalJsonStringify(working.snapshot.metadata) &&
      canonicalJsonStringify(installed.manifest) ===
        canonicalJsonStringify(
          working.snapshot.files.map(
            ({ contentBase64: _content, ...file }) => file
          )
        )
    ) {
      const location = {
        directory: working.directory,
        ...(item.category === ConfigItemCategory.Skill
          ? {}
          : {
              bindingPath: ConfigRuntimeMetadataSchema.parse(
                working.snapshot.metadata
              ).entrypoint,
            }),
      };
      const identities = new ConfigSyncIdentity();
      const identity = await identities.read(location, item.category);
      if (identity?.itemId === item.itemId) {
        await guard.beforeCommit();
        if (
          canonicalJsonStringify(await this.load(item)) !==
          canonicalJsonStringify(expectedRecord)
        )
          throw new MetaError('Configuration base changed before installation');
        // Recovery and activation must not be hidden by matching payload bytes.
        const pending = readConfigFileSync({
          rootPath: this.directory,
          relativePath: `${item.itemId}.pending.json`,
          maxBytes: CONFIG_SYNC_MAX_BASE_BYTES,
          allowMissing: true,
        });
        if (!pending) {
          identities.assertMatches(location, item);
          this.assertFiles(
            working.directory,
            working.snapshot.files,
            installed.manifest.map(({ path: relative }) => relative)
          );
          guard.assertCanCommit();
          return false;
        }
      }
    }
    if (!directory) {
      if (!state.isDeleted)
        throw new MetaError('Configuration destination is unavailable');
      await guard.beforeCommit();
      if (
        canonicalJsonStringify(await this.load(item)) !==
        canonicalJsonStringify(expectedRecord)
      )
        throw new MetaError('Configuration base changed before installation');
      guard.assertCanCommit();
      if (expectedRecord)
        await this.bases.recordInstallation({
          installation: this.installation(item),
          remote,
          working,
          pendingActivation,
          expectedRevision: expectedRecord.revision,
          pin: item.pin,
          guard,
        });
      return true;
    }
    if (!path.isAbsolute(directory))
      throw new MetaError('Configuration destination must be absolute');
    if (!state.isDeleted) assertValidConfigItem(item.category, state.snapshot);
    await this.initialize();
    await createConfigDirectory(directory);
    // Separate from the base lock: serializes cooperating Pulls through file writes and acknowledgement.
    await withConfigFileLock(
      path.join(directory, '.factory-config-install'),
      async () => {
        if (
          canonicalJsonStringify(await this.load(item)) !==
          canonicalJsonStringify(expectedRecord)
        )
          throw new MetaError('Configuration base changed before installation');
        let before =
          expectedLocal && !expectedLocal.isDeleted
            ? expectedLocal.snapshot.files
            : [];
        const after = state.isDeleted ? [] : state.snapshot.files;
        const pending = this.pendingInstallation(item, expectedRecord);
        const recovering = pending?.directory === directory;
        if (recovering)
          before = [
            ...before,
            ...this.recoveredFiles(
              directory,
              pending.manifest.filter(
                (file) => !before.some((tracked) => tracked.path === file.path)
              )
            ),
          ];
        const paths = [
          ...new Set([...before, ...after].map((file) => file.path)),
        ];
        for (const relative of paths)
          await createConfigDirectory(
            path.dirname(path.join(directory, relative))
          );
        await guard.beforeCommit();
        const metadata = !state.isDeleted
          ? ConfigRuntimeMetadataSchema.parse(state.snapshot.metadata)
          : expectedRecord?.working && !expectedRecord.working.isDeleted
            ? expectedRecord.working.metadata
            : expectedLocal && !expectedLocal.isDeleted
              ? ConfigRuntimeMetadataSchema.parse(
                  expectedLocal.snapshot.metadata
                )
              : undefined;
        const location = metadata
          ? {
              directory,
              ...(item.category === ConfigItemCategory.Skill
                ? {}
                : { bindingPath: metadata.entrypoint }),
            }
          : undefined;
        const identities = new ConfigSyncIdentity();
        const initialImport = !expectedRecord && !expectedLocal && !recovering;
        let destinationIdentity: ConfigIdentity | undefined;
        if (initialImport && location && metadata) {
          guard.assertCanCommit();
          destinationIdentity = this.admitInitialImport(
            identities,
            location,
            metadata.entrypoint,
            paths,
            item
          );
        } else {
          this.assertFiles(directory, before, paths);
          if (location)
            destinationIdentity = await identities.read(
              location,
              item.category
            );
        }
        guard.assertCanCommit();
        if (destinationIdentity && destinationIdentity.itemId !== item.itemId) {
          throw new MetaError(
            'Another configuration owns this local destination'
          );
        }
        if (location && !state.isDeleted)
          await identities.relink({
            location,
            identity: item,
            expected: destinationIdentity,
            guard,
          });
        const pendingFile = path.join(
          this.directory,
          `${item.itemId}.pending.json`
        );
        const intent = serializeConfigDocument(
          {
            ...pending,
            schemaVersion: 1,
            directory,
            recordHash: this.recordHash(expectedRecord),
            manifest: [
              ...new Map(
                [...before, ...after].map(
                  ({ contentBase64: _content, ...file }) => [file.path, file]
                )
              ).values(),
            ],
          },
          CONFIG_SYNC_MAX_BASE_BYTES
        );
        await writeConfigFile(pendingFile, intent, guard.assertCanCommit);
        if (metadata) {
          const identity = await new ConfigSyncIdentity().read(
            {
              directory,
              ...(item.category === ConfigItemCategory.Skill
                ? {}
                : { bindingPath: metadata.entrypoint }),
            },
            item.category
          );
          if (identity && identity.itemId !== item.itemId)
            throw new ConfigSyncError(
              'Another configuration owns this local destination',
              ConfigSyncFailureReason.LocalChanged
            );
        }
        // No event-loop yield during these final comparisons and atomic replacements.
        this.assertFiles(directory, before, paths);
        for (const relative of paths) {
          guard.assertCanCommit();
          const file = after.find((entry) => entry.path === relative);
          const target = path.join(directory, relative);
          this.assertFiles(directory, before, [relative]);
          if (
            equalConfigFiles(
              before.find((entry) => entry.path === relative),
              file
            )
          )
            continue;
          if (file) {
            writeFileAtomicSync(
              target,
              Buffer.from(file.contentBase64, 'base64'),
              {
                mode: file.isExecutable ? 0o700 : 0o600,
              }
            );
          } else {
            fs.unlinkSync(target);
          }
        }
        await this.bases.recordInstallation({
          installation: this.installation(item),
          remote,
          working,
          pendingActivation,
          expectedRevision: expectedRecord?.revision,
          pin: item.pin,
          guard: {
            beforeCommit: async () => {
              await assertConfigDirectory(directory);
              this.assertFiles(directory, after, paths);
            },
            assertCanCommit: () => {
              this.assertFiles(directory, after, paths);
              guard.assertCanCommit();
            },
            signal: guard.signal,
          },
        });
        await fs.promises.unlink(pendingFile);
      },
      guard.signal
    );
    return true;
  }

  /** Resolve category-specific local layout and normalized inputs before the guarded installation. */
  async planInstallation(
    options: ConfigWorkspaceInstallation
  ): Promise<ConfigInstallPlan> {
    const observed = this.followedObservations.get(
      options.observed.installation
    );
    if (!observed)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    const { item } = observed;
    const installation = this.observations.get(observed.installation);
    if (!installation)
      throw new MetaError(
        'Configuration observation belongs to another workspace'
      );
    const sourceFilePath = observed.source?.filePath;
    const { configRoot: root } = options;
    if (!path.isAbsolute(root))
      throw new ConfigSyncError(
        'Configuration directory must be absolute',
        ConfigSyncFailureReason.InvalidInput
      );
    const prior = installation.record?.working;
    const metadata = options.state.isDeleted
      ? prior && !prior.isDeleted
        ? prior.metadata
        : observed.state && !observed.state.isDeleted
          ? ConfigRuntimeMetadataSchema.parse(observed.state.snapshot.metadata)
          : undefined
      : ConfigRuntimeMetadataSchema.parse(options.state.snapshot.metadata);
    if (!metadata) {
      const plan = this.planInstall(observed.installation, {
        remote: options.remote,
        working: { kind: 'deleted' },
      });
      const pending = installation.record?.pendingActivation;
      if (pending)
        this.activations.set(
          plan,
          structuredClone({
            item,
            state: options.state,
            pending,
            workspaceDirectory: this.directory,
          })
        );
      return plan;
    }
    let directory = prior && !prior.isDeleted ? prior.directory : undefined;
    if (
      !directory &&
      sourceFilePath &&
      item.category !== ConfigItemCategory.Plugin
    )
      directory = path.dirname(sourceFilePath);
    if (!directory) {
      switch (item.category) {
        case ConfigItemCategory.Skill:
          directory = this.skillDirectory(root, metadata.name);
          if (!directory)
            throw new ConfigSyncError(
              'Invalid local skill directory',
              ConfigSyncFailureReason.InvalidPayload
            );
          break;
        case ConfigItemCategory.Droid:
          directory = path.join(root, 'droids');
          break;
        case ConfigItemCategory.Command:
          directory = path.join(root, 'commands');
          break;
        case ConfigItemCategory.Instructions:
        case ConfigItemCategory.HookSet:
          directory = root;
          break;
        case ConfigItemCategory.Plugin:
          directory = path.join(root, 'plugins', 'config-items', item.itemId);
          break;
        default:
          assertNever(item.category);
      }
    }
    let plugin: ConfigPluginReference | undefined;
    if (item.category === ConfigItemCategory.Plugin) {
      const referenceState = options.state.isDeleted
        ? observed.state && !observed.state.isDeleted
          ? observed.state
          : installation.record?.state
        : options.state;
      if (referenceState && !referenceState.isDeleted) {
        const [snapshotFile] = referenceState.snapshot.files;
        if (snapshotFile === undefined) {
          throw new MetaError('Plugin configuration snapshot has no files');
        }
        const reference = ConfigPluginReferenceSchema.parse(
          JSON.parse(
            Buffer.from(snapshotFile.contentBase64, 'base64').toString('utf8')
          )
        );
        plugin = {
          ...reference,
          enabled: !options.state.isDeleted && reference.enabled,
        };
      }
    }
    let expectedLocal = plugin ? installation.current : observed.state;
    if (
      item.category === ConfigItemCategory.HookSet &&
      (sourceFilePath || installation.record) &&
      expectedLocal &&
      !expectedLocal.isDeleted
    ) {
      // Discovery normalizes hooks, but commit guards compare the actual on-disk bytes.
      const hookFile = readConfigFileSync({
        rootPath: directory,
        relativePath: 'hooks.json',
        maxBytes: CONFIG_SYNC_MAX_FILE_BYTES,
        allowMissing: true,
      });
      expectedLocal = {
        isDeleted: false,
        snapshot: {
          ...expectedLocal.snapshot,
          files: [
            ...expectedLocal.snapshot.files.filter(
              (file) => file.path !== 'hooks.json'
            ),
            ...(hookFile
              ? [
                  configPayload(
                    'hooks.json',
                    hookFile.bytes,
                    hookFile.isExecutable
                  ),
                ]
              : []),
          ],
        },
      };
    }
    const original = installation;
    let pendingActivation = installation.record?.pendingActivation;
    if (plugin) pendingActivation = { kind: 'plugin', reference: plugin };
    else if (
      item.category === ConfigItemCategory.HookSet &&
      !pendingActivation
    ) {
      const fallbacks = await new FactorySettingsFolder(
        directory
      ).observeHookFallbacks();
      if (fallbacks.settingsHash || fallbacks.legacyHash)
        pendingActivation = { kind: 'hooks', directory, fallbacks };
    }
    // Source-backed first installs have approved bytes but no installed checkpoint yet.
    // Plugin references live in their own file, not the source plugin's cache.
    const captured = { ...original, current: expectedLocal, directory };
    const plan = { itemId: item.itemId };
    if (!options.state.isDeleted)
      assertValidConfigItem(item.category, options.state.snapshot);
    this.plans.set(
      plan,
      structuredClone({
        observed: captured,
        remote: options.remote,
        pendingActivation,
        working: options.state.isDeleted
          ? { kind: 'deleted' }
          : { kind: 'files', directory, snapshot: options.state.snapshot },
      })
    );
    if (pendingActivation)
      this.activations.set(
        plan,
        structuredClone({
          item,
          workspaceDirectory: this.directory,
          pending: pendingActivation,
          state: options.state,
        })
      );
    return plan;
  }

  /** Capture the actual planned destination; callers cannot supply a receipt's binding. */
  pullReceiptDestination(
    plan: ConfigInstallPlan
  ): ConfigIdentityLocation | undefined {
    const selected = this.plans.get(plan);
    if (!selected)
      throw new MetaError('Configuration plan belongs to another workspace');
    if (selected.working.kind !== 'files') return undefined;
    return {
      directory: selected.working.directory,
      ...(selected.observed.item.category === ConfigItemCategory.Skill
        ? {}
        : {
            bindingPath: ConfigRuntimeMetadataSchema.parse(
              selected.working.snapshot.metadata
            ).entrypoint,
          }),
    };
  }

  /** Recheck receipt evidence after fresh admission, including recovery and identity state. */
  async verifyPullReceipt(
    observed: ConfigObservedFollow,
    destination: ConfigIdentityLocation
  ): Promise<boolean> {
    if (
      observed.kind !== 'installed' ||
      observed.installation.record.pendingActivation ||
      !arePathsEqual(observed.installation.directory, destination.directory)
    )
      return false;
    const identities = new ConfigSyncIdentity();
    const identity = await identities.read(destination, observed.item.category);
    if (identity?.itemId !== observed.item.itemId) return false;
    const record = await this.load(observed.item);
    if (
      canonicalJsonStringify(record) !==
      canonicalJsonStringify(observed.installation.record)
    )
      return false;
    const working = record?.working;
    if (
      !working ||
      working.isDeleted ||
      destination.bindingPath !==
        (observed.item.category === ConfigItemCategory.Skill
          ? undefined
          : working.metadata.entrypoint) ||
      canonicalJsonStringify(working.manifest) !==
        canonicalJsonStringify(
          observed.installation.current.snapshot.files.map(
            ({ contentBase64: _content, ...file }) => file
          )
        )
    )
      return false;
    const pending = readConfigFileSync({
      rootPath: this.directory,
      relativePath: `${observed.item.itemId}.pending.json`,
      maxBytes: CONFIG_SYNC_MAX_BASE_BYTES,
      allowMissing: true,
    });
    if (pending) return false;
    identities.assertMatches(destination, observed.item);
    this.assertObservationUnchanged(observed.installation);
    return true;
  }

  /** First installation phase; only the full installer consumes any remaining plugin work. */
  async writeInstallation(
    plan: ConfigInstallPlan,
    guard: ConfigCommitGuard
  ): Promise<{
    activation: ConfigPendingActivation | undefined;
    wroteFiles: boolean;
  }> {
    const activation = this.activations.get(plan);
    this.activations.delete(plan);
    const wroteFiles = await this.apply(plan, guard);
    return { activation, wroteFiles };
  }

  /** A new admission must still identify the exact files and pending work installed by the first phase. */
  async assertPendingActivation(
    activation: ConfigPendingActivation
  ): Promise<void> {
    if (activation.workspaceDirectory !== this.directory)
      throw new ConfigSyncError(
        'Configuration activation scope changed',
        ConfigSyncFailureReason.ScopeChanged
      );
    await this.assertInstalled(activation.item, activation.state);
    const record = await this.load(activation.item);
    if (
      canonicalJsonStringify(record?.pendingActivation) !==
      canonicalJsonStringify(activation.pending)
    )
      throw new ConfigSyncError(
        'Configuration activation changed',
        ConfigSyncFailureReason.LocalChanged
      );
  }

  /** Clear durable work only under a fresh post-settings-write admission. */
  async completeActivation(
    activation: ConfigPendingActivation,
    guard: ConfigCommitGuard
  ): Promise<void> {
    await this.assertPendingActivation(activation);
    const record = await this.load(activation.item);
    if (!record?.working)
      throw new MetaError('Configuration working checkpoint disappeared');
    let working: ConfigWorkingCopy = { kind: 'deleted' };
    if (!activation.state.isDeleted) {
      if (record.working.isDeleted)
        throw new MetaError('Configuration activation state changed');
      working = {
        kind: 'files',
        directory: record.working.directory,
        snapshot: activation.state.snapshot,
      };
    }
    await this.bases.recordInstallation({
      installation: record.installation,
      remote: { revision: record.revision, state: record.state },
      expectedRevision: record.revision,
      pin: activation.item.pin,
      working,
      guard: {
        ...guard,
        beforeCommit: async () => {
          await guard.beforeCommit();
          await this.assertPendingActivation(activation);
        },
      },
    });
  }
}
