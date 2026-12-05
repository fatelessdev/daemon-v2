import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';

import {
  CONFIG_SYNC_MAX_BATCH_ITEMS,
  CONFIG_SYNC_MAX_BATCH_RESPONSE_BYTES,
  CONFIG_SYNC_MAX_REQUEST_BYTES,
  ConfigItemIdSchema,
  ConfigItemCategory,
  ConfigSnapshotReferenceSchema,
} from '@factory/common/api/config-sync';
import { HookSettingsSchema } from '@factory/common/settings';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';

import { getFactoryHomeOperationalPath } from '../../../cli/src/home';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';
import { ConfigItemInstaller } from './ConfigItemInstaller';
import { ConfigPublication } from './ConfigPublication';
import { ConfigPublicationBatch } from './ConfigPublicationBatch';
import { ConfigPullAccess } from './ConfigPullAccess';
import {
  assertConfigSyncLifetime,
  isConfigItemSyncAvailable,
  openConfigSyncAccess,
} from './ConfigSyncAccess';
import { ConfigSyncEngine } from './ConfigSyncEngine';
import { ConfigSyncIdentity } from './ConfigSyncIdentity';
import { ConfigSyncReader } from './ConfigSyncReader';
import { ConfigSyncSources } from './ConfigSyncSources';
import { ConfigSyncWorkspace } from './ConfigSyncWorkspace';
import { CONFIG_SYNC_PULL_TIMEOUT_MS } from './constants';
import {
  ConfigAccessIntent,
  ConfigPreviewPurpose,
  ConfigConflictReason,
} from './enums';
import {
  ConfigImportBlockedError,
  ConfigSyncApiError,
  ConfigSyncError,
} from './errors';
import { createConfigDirectory, parseConfigDocument } from './files';
import {
  ConfigRuntimeMetadataSchema,
  ConfigPluginReferenceSchema,
} from './schemas';
import {
  equalConfigStates,
  configLocationPath,
  hashConfigState,
  readConfigRevision,
  getConfigSyncFailure,
} from './utils';
import { assertValidConfigItem } from './validation';

import type { ConfigCaptureScope } from './capture';
import type {
  ConfigPublicationContext,
  ConfigAccess,
  ConfigMergeConflict,
  ConfigWorkingLocation,
  ConfigCatalogState,
  ConfigCommitGuard,
  ConfigFollow,
  ConfigItemManagerOptions,
  ConfigItemState,
  ConfigLocalTarget,
  ConfigMergeBase,
  ConfigItemPreview,
  ConfigPublishApproval,
  ConfigPullReport,
  ConfigPullOptions,
  ConfigPullReceipt,
  ConfigPublicationOutcome,
  ConfigReviewDisplay,
  ConfigResolveRequest,
  ConfigIdentityChange,
  ConfigHeadChange,
  ConfigSourceObservation,
  ConfigObservedItem,
  ConfigObservedFollow,
  ConfigObservedSource,
  ConfigDiscoveredSource,
  UserConfigItemsOptions,
  ConfigLocalCandidate,
  ConfigBatchApproval,
  ConfigPublicationPage,
  ConfigBatchOutcome,
  ConfigSyncFailure,
} from './types';
import type {
  ConfigPayloadFile,
  ConfigReadResponse,
  ConfigSnapshotReference,
  ConfigItemSummary,
} from '@factory/common/api/config-sync';

type ConfigObservationOptions = {
  proposedItemId?: string;
  discovered?: ConfigDiscoveredSource[];
  purpose?: ConfigPreviewPurpose;
};

/** A plugin that could not be prepared was never installed, so the files-only preface would mislead. */
function filesOnlyMessage(failure: ConfigSyncFailure): string {
  return failure.reason === ConfigSyncFailureReason.PluginUnavailable
    ? failure.message
    : `Working files were installed, but activation did not complete. ${failure.message}`;
}

/** Explicit UI operations and daemon startup Pull share user-level scope and storage. */
export class ConfigItemManager {
  private readonly options: ConfigItemManagerOptions;

  private readonly deadline: number;

  private readonly sourceScopes = new WeakMap<
    ConfigDiscoveredSource[],
    ConfigCaptureScope
  >();

  constructor(options: ConfigItemManagerOptions) {
    this.options = options;
    this.deadline = options.deadline ?? Infinity;
  }

  private async operation<T>(
    intent: ConfigAccessIntent,
    action: (
      access: ConfigAccess,
      workspace: ConfigSyncWorkspace,
      deadline: number
    ) => Promise<T>,
    options: {
      timeoutMs?: number;
      deadline?: number;
      signal?: AbortSignal;
      drain?: () => Promise<void>;
      parentAccess?: ConfigPullAccess;
    } = {}
  ): Promise<T> {
    const controller = new AbortController();
    const deadline = Math.min(
      Date.now() + (options.timeoutMs ?? 30_000),
      options.deadline ?? Infinity,
      this.deadline,
      options.parentAccess?.deadline ?? Infinity
    );
    const expire = () =>
      controller.abort(
        new ConfigSyncError(
          'Configuration operation deadline expired',
          ConfigSyncFailureReason.Expired
        )
      );
    const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    const signal = AbortSignal.any([
      controller.signal,
      ...(this.options.signal ? [this.options.signal] : []),
      ...(options.signal ? [options.signal] : []),
      ...(options.parentAccess ? [options.parentAccess.guard.signal] : []),
    ]);
    let access: ConfigAccess | undefined;
    try {
      const parent = options.parentAccess;
      access = parent
        ? await parent.child({ intent, signal, deadline })
        : await openConfigSyncAccess(
            { ...this.options, signal, deadline },
            intent
          );
      await createConfigDirectory(this.options.root, signal);
      const workspace =
        parent?.workspace ??
        new ConfigSyncWorkspace(this.options.root, access.scope);
      return await waitForCloudOperation(
        action(access, workspace, deadline),
        signal
      );
    } catch (error) {
      assertConfigSyncLifetime(
        access ? AbortSignal.any([signal, access.guard.signal]) : signal,
        deadline
      );
      throw error;
    } finally {
      controller.abort();
      clearTimeout(timer);
      try {
        await options.drain?.();
      } finally {
        access?.close();
      }
    }
  }

  private async sources(
    scope?: ConfigCaptureScope,
    signal?: AbortSignal
  ): Promise<ConfigDiscoveredSource[]> {
    signal?.throwIfAborted();
    const capture = scope ?? (await this.options.sources(signal));
    signal?.throwIfAborted();
    const discovered = await capture.inspect();
    signal?.throwIfAborted();
    // Empty arrays still own their capture's issues; this never supplies cached inventory.
    this.sourceScopes.set(discovered, capture);
    return discovered;
  }

  private captureScopeFor(discovered: ConfigDiscoveredSource[]) {
    const capture = this.sourceScopes.get(discovered);
    if (!capture)
      throw new ConfigSyncError(
        'Configuration discovery provenance is unavailable',
        ConfigSyncFailureReason.SettingsUnavailable
      );
    return capture;
  }

  private approvalScopeHash(
    access: ConfigAccess,
    workspace: ConfigSyncWorkspace
  ): string {
    // Reuse the workspace's canonical account scope without exposing local paths.
    return createHash('sha256')
      .update(
        canonicalJsonStringify({
          workspace: workspace.directory,
          cwd: path.resolve(access.scope.cwd),
        })
      )
      .digest('hex');
  }

  private assertApprovalScope(
    approval: Pick<ConfigPublishApproval, 'scopeHash'>,
    access: ConfigAccess,
    workspace: ConfigSyncWorkspace
  ): void {
    if (approval.scopeHash !== this.approvalScopeHash(access, workspace))
      throw new ConfigSyncError(
        'Configuration approval scope changed. Refresh and review before publishing.',
        ConfigSyncFailureReason.ScopeChanged
      );
  }

  async catalog(cursor?: string): Promise<ConfigCatalogState> {
    return await this.operation(
      ConfigAccessIntent.Publish,
      async (access, workspace) => {
        const capture = await this.options.sources();
        const [catalog, follows, sources] = await Promise.all([
          access.client.list({ cursor, limit: 100, includeDeleted: 'true' }),
          workspace.list(),
          this.sources(capture),
        ]);
        const working: ConfigWorkingLocation[] = [];
        for (const item of follows) {
          try {
            const record = await workspace.load(item);
            if (record?.working && !record.working.isDeleted)
              working.push({
                itemId: item.itemId,
                revision: record.revision,
                directory: record.working.directory,
              });
          } catch (error) {
            logWarn(
              'Configuration catalog omitted an unreadable installation',
              {
                reason: getConfigSyncFailure(error).reason,
              }
            );
          }
        }
        const local: ConfigLocalCandidate[] = [];
        for (const source of sources) {
          const { candidate } = source;
          if (
            !candidate.itemId ||
            candidate.issue ||
            candidate.skipReason ||
            follows.some((item) => item.source?.sourceId === candidate.sourceId)
          ) {
            local.push(candidate);
            continue;
          }
          try {
            local.push({
              ...candidate,
              supportingFiles:
                (await this.sourceSupportingFiles(source, workspace)) ?? [],
            });
          } catch (error) {
            // An unreadable checkpoint must not silently become an empty selection.
            const failure = getConfigSyncFailure(error);
            logWarn(
              'Configuration catalog could not read a source checkpoint',
              {
                reason: failure.reason,
              }
            );
            local.push({
              ...candidate,
              skipReason: failure.message,
            });
          }
        }
        return {
          ...catalog,
          follows,
          working,
          local: [
            ...local,
            ...capture.issues.map((issue) => ({
              sourceId: issue.sourceId,
              name: issue.name,
              category: issue.category,
              filePath: configLocationPath(issue.location),
              skipReason: issue.message,
            })),
          ],
        };
      }
    );
  }

  /** No publication checkpoint is distinct from a published empty attachment selection. */
  private async sourceSupportingFiles(
    source: Pick<ConfigDiscoveredSource, 'candidate' | 'location'>,
    workspace: ConfigSyncWorkspace
  ): Promise<string[] | undefined> {
    if (!source.candidate.itemId) return undefined;
    const checkpoint = await workspace.loadSource(
      { itemId: source.candidate.itemId, category: source.candidate.category },
      source.location
    );
    if (!checkpoint) return undefined;
    if (checkpoint.state.isDeleted) return [];
    const { entrypoint } = ConfigRuntimeMetadataSchema.parse(
      checkpoint.state.snapshot.metadata
    );
    // Retain prior opt-in paths, never discover new local or remote attachments.
    return checkpoint.state.snapshot.files
      .map((file) => file.path)
      .filter((filePath) => filePath !== entrypoint);
  }

  private async observedFollow(
    item: ConfigFollow,
    workspace: ConfigSyncWorkspace,
    options: ConfigObservationOptions = {}
  ): Promise<ConfigObservedFollow> {
    return await workspace.observeFollowed(item, async (installation) => {
      let discovered = options.discovered;
      if (
        !item.source &&
        installation.kind === 'installed' &&
        (item.category === ConfigItemCategory.Plugin ||
          item.category === ConfigItemCategory.HookSet ||
          (item.category === ConfigItemCategory.Skill &&
            options.purpose === ConfigPreviewPurpose.Publish))
      ) {
        const sources = discovered ?? (await this.sources());
        discovered = sources;
        const capture = this.captureScopeFor(sources);
        const source = sources.find(
          (entry) =>
            entry.candidate.itemId === item.itemId &&
            entry.candidate.category === item.category &&
            workspace.matchesInstalledSource(installation, entry.location)
        );
        if (source) {
          if (source.candidate.issue || source.candidate.skipReason)
            throw new ConfigSyncError(
              'Configuration source is no longer publishable',
              ConfigSyncFailureReason.LocalChanged
            );
          const metadata = installation.current.snapshot.metadata;
          const { entrypoint } = ConfigRuntimeMetadataSchema.parse(metadata);
          const captured = await source.capture.capture(
            source.selection.sourceId,
            installation.current.snapshot.files
              .map((file) => file.path)
              .filter((file) => file !== entrypoint),
            metadata,
            options.purpose
          );
          if (captured.kind !== 'captured')
            throw new ConfigSyncError(
              'Configuration source is no longer publishable',
              ConfigSyncFailureReason.LocalChanged
            );
          const document = (file: ConfigPayloadFile) => {
            const bytes = Buffer.from(file.contentBase64, 'base64');
            if (item.category === ConfigItemCategory.Plugin)
              return parseConfigDocument(bytes, ConfigPluginReferenceSchema);
            return parseConfigDocument(bytes, HookSettingsSchema);
          };
          const files = captured.snapshot.files.map((file) => {
            if (
              file.path !== entrypoint ||
              item.category === ConfigItemCategory.Skill
            )
              return file;
            const physical = installation.current.snapshot.files.find(
              (installed) => installed.path === entrypoint
            );
            // Serializer formatting alone is not a local edit. Preserve actual
            // bytes until the effective settings differ from the installed document.
            return physical &&
              canonicalJsonStringify(document(physical)) ===
                canonicalJsonStringify(document(file))
              ? physical
              : file;
          });
          return {
            kind: 'source',
            item,
            state: {
              isDeleted: false,
              snapshot: {
                ...captured.snapshot,
                ...(item.category === ConfigItemCategory.Skill
                  ? {}
                  : { metadata }),
                files,
              },
            },
            base: installation.record,
            location: source.location,
          };
        }
        const issue = capture.issues.find(
          (entry) =>
            entry.category === item.category &&
            workspace.matchesInstalledSource(installation, entry.location)
        );
        // Without its source, the persisted reference would replay a stale enabled state.
        if (issue?.reason === ConfigSyncFailureReason.SettingsUnavailable)
          throw new ConfigSyncError(
            'Followed source settings are unavailable',
            issue.reason
          );
      }
      return await this.sourceObservation(item, workspace, {
        ...options,
        discovered,
      });
    });
  }

  private async local(
    target: ConfigLocalTarget,
    workspace: ConfigSyncWorkspace,
    options: ConfigObservationOptions = {}
  ): Promise<ConfigObservedItem & { state: ConfigItemState }> {
    if (target.kind === 'followed') {
      const item = (await workspace.list()).find(
        (follow) => follow.itemId === target.itemId
      );
      if (!item)
        throw new ConfigSyncError(
          'Configuration is no longer followed',
          ConfigSyncFailureReason.LocalChanged
        );
      const observed = await this.observedFollow(item, workspace, options);
      if (!observed.state)
        throw new ConfigSyncError(
          'Pull this configuration before reviewing it',
          ConfigSyncFailureReason.InvalidRecord
        );
      return observed.kind === 'never-installed'
        ? { ...observed, state: observed.state }
        : observed;
    }
    return await this.localSource(target, workspace, options);
  }

  private async localSource(
    target: Extract<ConfigLocalTarget, { kind: 'source' }>,
    workspace: ConfigSyncWorkspace,
    options: ConfigObservationOptions = {}
  ): Promise<ConfigObservedSource> {
    const { proposedItemId, discovered, purpose } = options;
    const sources = discovered ?? (await this.sources());
    this.captureScopeFor(sources);
    const source = sources.find(
      ({ candidate }) => candidate.sourceId === target.sourceId
    );
    if (!source)
      throw new ConfigSyncError(
        'Configuration source changed; reload its preview',
        ConfigSyncFailureReason.LocalChanged
      );
    if (source.candidate.issue || source.candidate.skipReason)
      throw new ConfigSyncError(
        'This configuration source cannot be published; refresh its discovery result',
        ConfigSyncFailureReason.InvalidInput
      );
    if (
      proposedItemId &&
      source.candidate.itemId &&
      source.candidate.itemId !== proposedItemId
    )
      throw new ConfigSyncError(
        'Configuration identity changed after preview',
        ConfigSyncFailureReason.LocalChanged
      );
    const item = {
      itemId: source.candidate.itemId ?? proposedItemId ?? randomUUID(),
      category: source.candidate.category,
    };
    const record = await workspace.loadSource(item, source.location);
    const followed = (await workspace.list()).find(
      (entry) =>
        entry.itemId === item.itemId &&
        entry.source?.sourceId === target.sourceId
    );
    const installation = followed ? await workspace.load(followed) : undefined;
    // Unfollow/republish can approve a newer skill file set than the old installation.
    const working =
      item.category === ConfigItemCategory.Skill &&
      record &&
      installation &&
      BigInt(record.revision) > BigInt(installation.revision)
        ? undefined
        : installation?.working;
    // Discovery owns known local fields, not informational fields written by newer clients.
    // Prefer the installed metadata after Pull over an older source publication checkpoint.
    const retainedMetadata =
      working && !working.isDeleted
        ? working.metadata
        : record && !record.state.isDeleted
          ? record.state.snapshot.metadata
          : undefined;
    // Pull retains only reviewed files. Publishing discovers the folder afresh,
    // then the acknowledged manifest becomes the next Pull's owned selection.
    const approvedFiles =
      working && !working.isDeleted
        ? working.manifest
        : record && !record.state.isDeleted
          ? record.state.snapshot.files
          : undefined;
    const supportingFiles =
      item.category === ConfigItemCategory.Skill &&
      approvedFiles &&
      retainedMetadata
        ? approvedFiles
            .map((file) => file.path)
            .filter(
              (filePath) =>
                filePath !==
                ConfigRuntimeMetadataSchema.parse(retainedMetadata).entrypoint
            )
        : target.supportingFiles;
    const captured = await source.capture.capture(
      source.selection.sourceId,
      supportingFiles,
      retainedMetadata,
      purpose
    );
    if (captured.kind !== 'captured')
      throw new ConfigSyncError(
        'Configuration belongs to its parent item',
        ConfigSyncFailureReason.InvalidInput
      );
    return {
      kind: 'source',
      item,
      state: { isDeleted: false, snapshot: captured.snapshot },
      base: record,
      location: source.location,
    };
  }

  private async previewWithAccess(options: {
    target: ConfigLocalTarget;
    purpose: ConfigPreviewPurpose;
    itemId?: string;
    access: ConfigAccess;
    workspace: ConfigSyncWorkspace;
    discovered?: Awaited<ReturnType<ConfigItemManager['sources']>>;
    read?: (itemId: string, revision?: string) => Promise<ConfigReadResponse>;
    observed?: Awaited<ReturnType<ConfigItemManager['local']>>;
  }): Promise<ConfigItemPreview> {
    const { target, purpose, itemId, access, workspace } = options;
    if (purpose === ConfigPreviewPurpose.Resolve && target.kind !== 'followed')
      throw new ConfigSyncError(
        'Conflict resolution requires a followed configuration',
        ConfigSyncFailureReason.InvalidInput
      );
    const local =
      options.observed ??
      (await this.local(target, workspace, {
        proposedItemId: itemId,
        discovered: options.discovered,
        purpose,
      }));
    const read =
      options.read ??
      ((id: string, revision?: string) => access.client.read(id, revision));
    const pin =
      purpose === ConfigPreviewPurpose.Resolve ? local.item.pin : undefined;
    let remote: ConfigMergeBase | undefined;
    try {
      const response = await read(local.item.itemId, pin);
      remote = readConfigRevision(response, local.item, pin);
    } catch (error) {
      if (!(error instanceof ConfigSyncApiError && error.status === 404))
        throw error;
      logWarn('Configuration preview has no readable cloud revision', {
        reason: ConfigSyncFailureReason.RemoteUnavailable,
        phase: 'preview',
        statusCode: error.status,
      });
    }
    let candidate: ConfigItemState | undefined;
    let conflicts: ConfigMergeConflict[] = [];
    if (remote) {
      // Freeze this review's selected revision; the mutation rechecks selection and approved bytes.
      const result = await new ConfigSyncReader({
        read: (id, revision) => read(id, revision ?? remote?.revision),
      }).pull(
        {
          ...local.item,
          local: local.state,
          base: local.base,
        },
        pin
      );
      if (result.kind === 'pulled') candidate = result.state;
      else conflicts = result.conflicts;
    } else if (local.base) {
      conflicts = [{ reason: ConfigConflictReason.BaseExpired }];
    } else {
      candidate = local.state;
    }
    const display: ConfigReviewDisplay = {
      scopeHash: this.approvalScopeHash(access, workspace),
      ...(pin ? { pin } : {}),
      target,
      itemId: local.item.itemId,
      category: local.item.category,
      baseRevision: local.base?.revision,
      remote,
      local: local.state,
      candidate,
      localHash: hashConfigState(local.state),
      candidateHash: candidate ? hashConfigState(candidate) : undefined,
      conflicts,
    };
    if (purpose === ConfigPreviewPurpose.Resolve && remote)
      return {
        ...display,
        purpose,
        status: 'ready',
        approval: {
          scopeHash: display.scopeHash,
          itemId: local.item.itemId,
          pin,
          expectedRevision: remote.revision,
          localHash: display.localHash,
        },
      };
    if (
      purpose === ConfigPreviewPurpose.Publish &&
      candidate &&
      display.candidateHash &&
      !conflicts.length
    )
      return {
        ...display,
        purpose,
        status: 'ready',
        candidate,
        candidateHash: display.candidateHash,
        approval: {
          scopeHash: display.scopeHash,
          target,
          itemId: local.item.itemId,
          expectedRevision: remote?.revision,
          localHash: display.localHash,
          candidateHash: display.candidateHash,
        },
      };
    return { ...display, purpose, status: 'blocked' };
  }

  /** Publication always reviews the head; resolution reviews the followed pin without granting upload permission. */
  async preview(
    target: ConfigLocalTarget,
    purpose: ConfigPreviewPurpose = ConfigPreviewPurpose.Publish
  ): Promise<ConfigItemPreview> {
    const intents: Record<ConfigPreviewPurpose, ConfigAccessIntent> = {
      publish: ConfigAccessIntent.Publish,
      resolve: ConfigAccessIntent.Pull,
    };
    return await this.operation(intents[purpose], async (access, workspace) => {
      const followed =
        target.kind === 'source'
          ? (await workspace.list()).find(
              (item) => item.source?.sourceId === target.sourceId
            )
          : undefined;
      if (
        followed &&
        followed.category !== ConfigItemCategory.Skill &&
        target.kind === 'source' &&
        canonicalJsonStringify(followed.source?.supportingFiles) !==
          canonicalJsonStringify(target.supportingFiles)
      )
        throw new ConfigSyncError(
          'Update the followed attachment selection before reviewing publication',
          ConfigSyncFailureReason.LocalChanged
        );
      return await this.previewWithAccess({
        target: followed
          ? { kind: 'followed', itemId: followed.itemId }
          : target,
        access,
        workspace,
        purpose,
      });
    });
  }

  /** One admission and bounded cloud snapshot batches prepare a page of local reviews. */
  async publicationPreview(cursor?: string): Promise<ConfigPublicationPage> {
    return await this.operation(
      ConfigAccessIntent.Publish,
      async (access, workspace) => {
        const capture = await this.options.sources();
        const discovered = await this.sources(capture);
        const follows = await workspace.list();
        const sources: Pick<
          ConfigDiscoveredSource,
          'candidate' | 'location'
        >[] = [
          ...discovered,
          ...capture.issues.map((issue) => ({
            location: issue.location,
            candidate: {
              sourceId: issue.sourceId,
              name: issue.name,
              category: issue.category,
              filePath: configLocationPath(issue.location),
              skipReason: issue.message,
            },
          })),
        ]
          .sort((left, right) =>
            left.candidate.sourceId.localeCompare(right.candidate.sourceId)
          )
          .filter((source) => !cursor || source.candidate.sourceId > cursor);
        const selected: Array<{
          source: ConfigLocalCandidate;
          target: ConfigLocalTarget;
          local?: Awaited<ReturnType<ConfigItemManager['local']>>;
          message?: string;
        }> = [];
        let capturedBytes = 0;
        for (const source of sources) {
          if (selected.length >= CONFIG_SYNC_MAX_BATCH_ITEMS) break;
          const followed = follows.find(
            (item) => item.source?.sourceId === source.candidate.sourceId
          );
          let reviewTarget: ConfigLocalTarget = followed
            ? { kind: 'followed', itemId: followed.itemId }
            : {
                kind: 'source',
                sourceId: source.candidate.sourceId,
                supportingFiles: [],
              };
          const skip =
            source.candidate.skipReason ??
            (source.candidate.issue
              ? 'This item has a duplicate configuration identity.'
              : undefined);
          if (skip) {
            selected.push({
              source: source.candidate,
              target: reviewTarget,
              message: skip,
            });
            continue;
          }
          try {
            let local:
              | Awaited<ReturnType<ConfigItemManager['local']>>
              | undefined;
            if (!followed && source.candidate.itemId) {
              const imported = follows.find(
                (item) =>
                  !item.source &&
                  item.itemId === source.candidate.itemId &&
                  item.category === source.candidate.category
              );
              if (imported) {
                const installed = await this.observedFollow(
                  imported,
                  workspace,
                  { discovered, purpose: ConfigPreviewPurpose.Publish }
                );
                if (
                  installed.kind === 'installed' &&
                  workspace.matchesInstalledSource(
                    installed.installation,
                    source.location
                  )
                ) {
                  reviewTarget = { kind: 'followed', itemId: imported.itemId };
                  local = installed;
                }
              }
            }
            if (reviewTarget.kind === 'source' && source.candidate.itemId) {
              reviewTarget.supportingFiles =
                (await this.sourceSupportingFiles(source, workspace)) ?? [];
            }
            local ??= await this.local(reviewTarget, workspace, {
              discovered,
              purpose: ConfigPreviewPurpose.Publish,
            });
            const bytes = Buffer.byteLength(JSON.stringify(local.state));
            if (
              selected.length &&
              capturedBytes + bytes > CONFIG_SYNC_MAX_REQUEST_BYTES
            )
              break;
            selected.push({
              source: source.candidate,
              target: reviewTarget,
              local,
            });
            capturedBytes += bytes;
          } catch (error) {
            logWarn('Configuration batch source could not be captured', {
              reason: getConfigSyncFailure(error).reason,
              phase: 'preview',
            });
            selected.push({
              source: source.candidate,
              target: reviewTarget,
              message: getConfigSyncFailure(error).message,
            });
          }
        }
        const references = new Map<string, ConfigSnapshotReference>();
        for (const entry of selected) {
          if (
            !entry.local ||
            (!entry.source.itemId && entry.target.kind !== 'followed')
          )
            continue;
          const { item } = entry.local;
          const reference = { itemId: item.itemId };
          references.set(ConfigSyncReader.snapshotKey(reference), reference);
        }
        const snapshots = await ConfigSyncReader.snapshots(access.client, [
          ...references.values(),
        ]);
        const read = async (itemId: string, revision?: string) => {
          const snapshot = snapshots.get(
            ConfigSyncReader.snapshotKey({ itemId, revision })
          );
          if (!snapshot) throw new ConfigSyncApiError(404);
          if (snapshot instanceof ConfigSyncApiError) throw snapshot;
          return snapshot;
        };
        const entries: ConfigPublicationPage['entries'] = [];
        let responseBytes = 1024;
        for (const entry of selected) {
          if (!entry.local) {
            entries.push({
              source: entry.source,
              status: 'skipped',
              message: entry.message,
            });
            continue;
          }
          try {
            const preview = await this.previewWithAccess({
              target: entry.target,
              itemId: entry.local.item.itemId,
              purpose: ConfigPreviewPurpose.Publish,
              access,
              workspace,
              discovered,
              read,
              observed: entry.local,
            });
            const bytes = Buffer.byteLength(JSON.stringify(preview)) * 2 + 2048;
            if (entries.length && responseBytes + bytes > 12 * 1024 * 1024)
              break;
            let status: ConfigPublicationPage['entries'][number]['status'];
            if (
              !preview.candidate ||
              !preview.candidateHash ||
              preview.conflicts.length
            )
              status = 'conflict';
            else if (!preview.remote) status = 'new';
            else if (equalConfigStates(preview.candidate, preview.remote.state))
              status = 'unchanged';
            else status = 'changed';
            if (
              status === 'unchanged' &&
              preview.remote &&
              !preview.local.isDeleted &&
              equalConfigStates(preview.local, preview.remote.state) &&
              entry.local.base?.revision !== preview.remote.revision
            ) {
              const captured = discovered.find(
                (source) => source.candidate.sourceId === entry.source.sourceId
              );
              if (!captured)
                throw new ConfigSyncError(
                  'Configuration source changed',
                  ConfigSyncFailureReason.LocalChanged
                );
              const snapshot = preview.local.snapshot;
              let currentCapture = captured;
              const assertCurrent = () => {
                access.guard.assertCanCommit();
                currentCapture.capture.assertUnchanged(
                  currentCapture.selection.sourceId,
                  snapshot
                );
              };
              // This only remembers bytes already present on both sides; it neither
              // installs configuration nor grants permission for a cloud write.
              await workspace.acknowledgeObservation(
                entry.local,
                preview.remote,
                {
                  beforeCommit: async () => {
                    const fresh = (await this.sources()).find(
                      (source) =>
                        source.candidate.sourceId === entry.source.sourceId
                    );
                    if (
                      !fresh ||
                      fresh.candidate.issue ||
                      fresh.candidate.skipReason ||
                      fresh.candidate.itemId !== entry.local?.item.itemId
                    )
                      throw new ConfigSyncError(
                        'Configuration source changed',
                        ConfigSyncFailureReason.LocalChanged
                      );
                    currentCapture = fresh;
                    assertCurrent();
                  },
                  assertCanCommit: assertCurrent,
                  signal: access.guard.signal,
                }
              );
            }
            entries.push({
              source: entry.source,
              status,
              preview,
              ...((status === 'new' || status === 'changed') &&
              preview.status === 'ready' &&
              preview.purpose === 'publish'
                ? {
                    approval: {
                      ...preview.approval,
                      candidate: preview.candidate,
                      ...(preview.baseRevision && preview.remote
                        ? {
                            baseRevision: preview.baseRevision,
                            remoteHash: hashConfigState(preview.remote.state),
                          }
                        : {}),
                    },
                  }
                : {}),
              ...(status === 'conflict'
                ? {
                    message:
                      'This item has conflicting changes and needs a separate review. Nothing will be uploaded.',
                  }
                : {}),
            });
            responseBytes += bytes;
          } catch (error) {
            logWarn('Configuration batch preview could not be prepared', {
              reason: getConfigSyncFailure(error).reason,
              phase: 'preview',
            });
            entries.push({
              source: entry.source,
              status: 'skipped',
              message: getConfigSyncFailure(error).message,
            });
          }
        }
        const last = entries.at(-1)?.source.sourceId;
        return {
          entries,
          ...(last && sources.some((source) => source.candidate.sourceId > last)
            ? { nextCursor: last }
            : {}),
        };
      }
    );
  }

  private publicationContext(
    access: ConfigAccess,
    workspace: ConfigSyncWorkspace
  ): ConfigPublicationContext {
    // Invalidation, resolution and inspection share one lane, never one cached result.
    let discovery: Promise<unknown> = Promise.resolve();
    const sources = () => {
      access.guard.assertCanCommit();
      const pending = discovery.then(() => {
        access.guard.assertCanCommit();
        return this.sources(undefined, access.guard.signal);
      });
      discovery = pending.then(
        () => undefined,
        () => undefined
      );
      return waitForCloudOperation(pending, access.guard.signal);
    };
    return {
      access,
      workspace,
      scopeHash: this.approvalScopeHash(access, workspace),
      sources,
      observe: (approval, discovered) =>
        waitForCloudOperation(
          (async () => {
            access.guard.assertCanCommit();
            const selected = discovered ?? (await sources());
            access.guard.assertCanCommit();
            return await this.local(approval.target, workspace, {
              proposedItemId: approval.itemId,
              discovered: selected,
              purpose: ConfigPreviewPurpose.Publish,
            });
          })(),
          access.guard.signal
        ),
      checkpointGuard: (observed) =>
        observed.kind === 'source'
          ? access.guard
          : this.workingCommitGuard({
              item: observed.item,
              source: observed.source,
              access,
              workspace,
              purpose: ConfigPreviewPurpose.Publish,
              sources,
            }),
    };
  }

  /** Publish only approved changes. Cloud heads are checked atomically by the batch endpoint. */
  async publishBatch(
    approvals: ConfigBatchApproval[]
  ): Promise<ConfigBatchOutcome> {
    const approved = structuredClone(approvals);
    if (
      new Set(approved.map((approval) => approval.itemId)).size !==
      approved.length
    )
      throw new ConfigSyncError(
        'Duplicate publication identities',
        ConfigSyncFailureReason.InvalidInput
      );
    const results: ConfigBatchOutcome['results'] = [];
    let publication: ConfigPublication | undefined;
    try {
      return await this.operation(
        ConfigAccessIntent.Publish,
        async (access, workspace) => {
          const context = this.publicationContext(access, workspace);
          publication = new ConfigPublication(context);
          await new ConfigPublicationBatch(context, publication).publish(
            approved,
            results
          );
          return { results };
        },
        { drain: async () => publication?.stopAndDrain() }
      );
    } catch (error) {
      publication?.recover();
      if (
        !results.some(
          (result) =>
            result.status === 'published' || result.status === 'unchanged'
        )
      )
        throw error;
      logWarn('Configuration batch stopped after confirmed publications', {
        reason: getConfigSyncFailure(error).reason,
        phase: 'publish',
      });
      const completed = new Set(results.map((result) => result.itemId));
      for (const approval of approved) {
        if (!completed.has(approval.itemId))
          results.push({
            itemId: approval.itemId,
            status: 'failed',
            message: getConfigSyncFailure(error).message,
          });
      }
      return { results };
    }
  }

  async publish(
    approval: ConfigPublishApproval
  ): Promise<ConfigPublicationOutcome> {
    const approved = structuredClone(approval);
    let confirmed:
      | Extract<ConfigPublicationOutcome, { kind: 'published' }>
      | undefined;
    let publication: ConfigPublication | undefined;
    let checkpointRecorded = false;
    try {
      return await this.operation(
        ConfigAccessIntent.Publish,
        async (access, workspace) => {
          publication = new ConfigPublication(
            this.publicationContext(access, workspace)
          );
          publication.assertScope(approved);
          const preview = await this.previewWithAccess({
            ...approved,
            purpose: ConfigPreviewPurpose.Publish,
            access,
            workspace,
          });
          if (
            preview.status !== 'ready' ||
            preview.purpose !== 'publish' ||
            preview.remote?.revision !== approved.expectedRevision
          )
            throw new ConfigSyncError(
              'Configuration changed after preview; review it before publishing',
              ConfigSyncFailureReason.LocalChanged
            );
          const lifecycle = publication;
          const entry = await lifecycle.prepare(approved, preview.candidate);
          let outcome: ConfigPublicationOutcome | undefined;
          await lifecycle.commit<ConfigPublicationOutcome>([entry], {
            reject: (_entry, error) => {
              throw error;
            },
            record: (result) => {
              outcome = result;
              if (result.kind === 'published') confirmed = result;
            },
            recover: (result) => {
              if (result.kind === 'published' && !checkpointRecorded)
                result.localRecovery = 'refresh-review';
            },
            acknowledged: (result) => {
              if (result.kind === 'published') {
                checkpointRecorded = true;
                delete result.localRecovery;
              }
            },
            write: async () => {
              const engine = new ConfigSyncEngine(
                access.client,
                ({ state, expectedRevision }) =>
                  lifecycle.validate(entry, state, expectedRevision)
              );
              const result = preview.remote
                ? await engine.publish({
                    ...entry.local.item,
                    base: entry.local.base,
                    local: entry.local.state,
                  })
                : entry.candidate.isDeleted
                  ? undefined
                  : await engine.create({
                      ...entry.local.item,
                      snapshot: entry.candidate.snapshot,
                    });
              if (!result)
                throw new ConfigSyncError(
                  'Cannot create a deleted configuration',
                  ConfigSyncFailureReason.InvalidInput
                );
              switch (result.kind) {
                case 'synchronized':
                  return [
                    {
                      entry,
                      remote: {
                        revision: result.revision,
                        state: result.state,
                      },
                      outcome: {
                        kind: 'published',
                        revision: result.revision,
                        localUpdateAvailable: result.needsLocalUpdate,
                      },
                    },
                  ];
                case 'conflict':
                  return [
                    {
                      entry,
                      outcome: {
                        kind: 'review-required',
                        conflicts: result.conflicts,
                      },
                    },
                  ];
                case 'retry':
                  return [
                    {
                      entry,
                      outcome: {
                        kind: 'unconfirmed',
                        recovery: 'refresh-history',
                      },
                    },
                  ];
                default:
                  return assertNever(result);
              }
            },
          });
          if (!outcome)
            throw new ConfigSyncError(
              'Publication could not be confirmed',
              ConfigSyncFailureReason.RemoteUnavailable
            );
          return outcome;
        },
        { drain: async () => publication?.stopAndDrain() }
      );
    } catch (error) {
      publication?.recover();
      if (!confirmed) throw error;
      if (checkpointRecorded) return confirmed;
      logWarn(
        'Configuration published, but its local checkpoint needs review',
        { reason: getConfigSyncFailure(error).reason }
      );
      return { ...confirmed, localRecovery: 'refresh-review' };
    }
  }

  async follow(item: ConfigFollow, enabled: boolean): Promise<void> {
    await this.operation(
      ConfigAccessIntent.Publish,
      async (access, workspace) => {
        if (enabled)
          readConfigRevision(
            await access.client.read(item.itemId, item.pin),
            item,
            item.pin
          );
        if (enabled && item.source)
          await this.sourceObservation(item, workspace);
        await workspace.follow(item, enabled, access.guard);
      }
    );
  }

  private async sourceObservation(
    item: ConfigFollow,
    workspace: ConfigSyncWorkspace,
    options: ConfigObservationOptions = {}
  ) {
    if (!item.source) return undefined;
    const sources = options.discovered ?? (await this.sources());
    const capture = this.captureScopeFor(sources);
    const candidate = sources.find(
      (entry) => entry.candidate.sourceId === item.source?.sourceId
    );
    if (!candidate) {
      const issue = capture.issues.find(
        (entry) => entry.sourceId === item.source?.sourceId
      );
      // Settings that have not loaded yet resolve on their own; relink guidance would mislead.
      if (issue?.reason === ConfigSyncFailureReason.SettingsUnavailable)
        throw new ConfigSyncError(
          'Followed source settings are unavailable',
          issue.reason
        );
    }
    if (
      candidate?.candidate.issue ||
      candidate?.candidate.skipReason ||
      candidate?.candidate.itemId !== item.itemId ||
      candidate.candidate.category !== item.category
    )
      throw new ConfigSyncError(
        'Followed source identity changed; explicitly relink before pulling',
        ConfigSyncFailureReason.LocalChanged
      );
    return await this.localSource(item.source, workspace, {
      ...options,
      proposedItemId: item.itemId,
      discovered: sources,
    });
  }

  private installer({
    deadline,
    signal,
    parentAccess,
    refreshSettings,
  }: {
    deadline?: number;
    signal?: AbortSignal;
    parentAccess?: ConfigPullAccess;
    refreshSettings?: (itemId: string) => void;
  } = {}): ConfigItemInstaller {
    const expiresAt = deadline ?? Math.min(this.deadline, Date.now() + 30_000);
    return new ConfigItemInstaller(
      this.options,
      async (action, operationOptions) =>
        await this.operation(ConfigAccessIntent.Pull, action, {
          ...operationOptions,
          deadline: expiresAt,
          signal,
          parentAccess,
        }),
      refreshSettings
    );
  }

  async pull({
    timeoutMs = CONFIG_SYNC_PULL_TIMEOUT_MS,
    completed = new Map<string, ConfigPullReceipt>(),
  }: ConfigPullOptions = {}): Promise<ConfigPullReport> {
    const access = await ConfigPullAccess.open({ ...this.options, timeoutMs });
    return await access.run(async () => {
      const changedItems = new Set<string>();
      let refreshFailure: ConfigSyncFailure | undefined;
      let report: ConfigPullReport;
      try {
        report = await this.pullWithAccess(
          access,
          access.deadline,
          completed,
          (itemId) => {
            changedItems.add(itemId);
          }
        );
      } finally {
        // Every installer has drained its writes before refreshing, even on cancellation.
        if (changedItems.size) {
          try {
            this.options.settingsManager.refresh({ scope: 'local' });
          } catch (error) {
            completed.clear();
            refreshFailure = getConfigSyncFailure(error);
            logWarn('Configuration Pull settings refresh did not complete', {
              reason: refreshFailure.reason,
            });
          }
        }
      }
      if (refreshFailure)
        report.items = report.items.map((item) =>
          changedItems.has(item.itemId) &&
          (item.status === 'updated' ||
            item.status === 'unpublished' ||
            item.status === 'unchanged')
            ? {
                itemId: item.itemId,
                status: 'unavailable',
                message: `Working files were installed, but settings refresh did not complete. ${refreshFailure.message}`,
              }
            : item
        );
      return report;
    });
  }

  /** One admission covers this attempt; child operations retain their own deadlines and write guards. */
  private async pullWithAccess(
    parentAccess: ConfigPullAccess,
    deadline: number,
    completed: Map<string, ConfigPullReceipt>,
    refreshSettings: (itemId: string) => void
  ): Promise<ConfigPullReport> {
    let tracking: Promise<ConfigFollow[]> | undefined;
    const retry: { failure?: ConfigSyncFailure } = {};
    const report: ConfigPullReport = { items: [] };
    const heads = new Map<string, ConfigItemSummary>();
    const { items, directory } = await this.operation(
      ConfigAccessIntent.Pull,
      async (access, workspace) => {
        const known = new Set(
          (await workspace.list()).map((item) => item.itemId)
        );
        const missing: ConfigFollow[] = [];
        let sources: ConfigDiscoveredSource[] | undefined;
        let cursor: string | undefined;
        const cursors = new Set<string>();
        do {
          const page = await access.client.list({ cursor, limit: 100 });
          for (const item of page.items) {
            heads.set(item.itemId.toLowerCase(), item);
            if (item.isDeleted || known.has(item.itemId)) continue;
            sources ??= await this.sources();
            const source = sources.find(
              ({ candidate }) =>
                candidate.itemId === item.itemId &&
                candidate.category === item.category
            );
            try {
              if (source?.candidate.issue || source?.candidate.skipReason)
                throw new ConfigSyncError(
                  'Configuration source is unavailable; resolve its local discovery issue before pulling',
                  ConfigSyncFailureReason.LocalChanged
                );
              const supportingFiles = source
                ? await this.sourceSupportingFiles(source, workspace)
                : undefined;
              // A published source may also have an installation. Only imports
              // without a publication checkpoint rely on its attachment manifest.
              const installed = source ? await workspace.load(item) : undefined;
              missing.push({
                itemId: item.itemId,
                category: item.category,
                ...(source &&
                  (supportingFiles !== undefined || !installed) && {
                    source: {
                      kind: 'source',
                      sourceId: source.selection.sourceId,
                      supportingFiles: supportingFiles ?? [],
                    },
                  }),
              });
            } catch (error) {
              const failure = getConfigSyncFailure(error);
              logWarn('Configuration Pull could not prepare a local source', {
                reason: failure.reason,
              });
              report.items.push({
                itemId: item.itemId,
                status: 'unavailable',
                message: failure.message,
              });
            }
            known.add(item.itemId);
          }
          cursor = page.nextCursor;
          if (cursor && cursors.has(cursor)) throw new ConfigSyncApiError(502);
          if (cursor) cursors.add(cursor);
        } while (cursor);
        await access.guard.beforeCommit();
        tracking = workspace.followMissing(missing, access.guard);
        return {
          items: await tracking,
          directory: workspace.directory,
        };
      },
      { parentAccess }
    ).finally(async () => {
      // Discovery can enter a follow write before its admission is cancelled.
      if (tracking) await Promise.allSettled([tracking]);
    });
    const totalCount = items.length + report.items.length;
    const recordResults = (results: ConfigPullReport['items']) => {
      report.items.push(...results);
      logInfo('Configuration Pull progress', {
        processedCount: report.items.length,
        totalCount,
      });
    };
    const installer = this.installer({
      deadline,
      parentAccess,
      refreshSettings,
    });
    const assertScope = (workspace: ConfigSyncWorkspace) => {
      if (workspace.directory !== directory)
        throw new ConfigSyncError(
          'Configuration Pull account scope changed',
          ConfigSyncFailureReason.ScopeChanged
        );
    };
    let useBatch = true;
    for (
      let offset = 0;
      offset < items.length;
      offset += CONFIG_SYNC_MAX_BATCH_ITEMS
    ) {
      let remaining = items
        .slice(offset, offset + CONFIG_SYNC_MAX_BATCH_ITEMS)
        .flatMap((item) => {
          const reference = ConfigSnapshotReferenceSchema.safeParse({
            itemId: item.itemId,
            ...(item.pin === undefined ? {} : { revision: item.pin }),
          });
          if (!reference.success) {
            report.items.push({
              itemId: item.itemId,
              status: 'unavailable',
              message: getConfigSyncFailure(
                new ConfigSyncError(
                  'Saved configuration reference is invalid',
                  ConfigSyncFailureReason.InvalidInput
                )
              ).message,
            });
            return [];
          }
          return [{ item, reference: reference.data }];
        });
      while (remaining.length) {
        const currentItems = remaining;
        // Distinct saved spellings can normalize to the same wire reference.
        const requested = [
          ...new Map(
            remaining.map(({ reference }) => [
              ConfigSyncReader.snapshotKey(reference),
              reference,
            ])
          ).values(),
        ];
        const page = useBatch
          ? await this.operation(
              ConfigAccessIntent.Pull,
              async (access, workspace) => {
                assertScope(workspace);
                try {
                  const cached = {
                    snapshots: new Map<string, ConfigMergeBase>(),
                    bytes: 0,
                  };
                  for (let index = 0; index < currentItems.length; index += 4)
                    await Promise.all(
                      currentItems
                        .slice(index, index + 4)
                        .map(async ({ item, reference }) => {
                          access.guard.assertCanCommit();
                          try {
                            const record = await workspace.load(item);
                            if (!record) return;
                            const retained = ConfigSyncReader.retainedSnapshot({
                              item,
                              head: heads.get(item.itemId.toLowerCase()),
                              record,
                              remainingBytes:
                                CONFIG_SYNC_MAX_BATCH_RESPONSE_BYTES -
                                cached.bytes,
                            });
                            if (retained) {
                              cached.snapshots.set(
                                ConfigSyncReader.snapshotKey(reference),
                                retained.snapshot
                              );
                              cached.bytes += retained.bytes;
                            }
                          } catch (error) {
                            // The item's normal observation reports unreadable local state.
                            logWarn(
                              'Configuration retained snapshot cannot be reused',
                              {
                                reason: getConfigSyncFailure(error).reason,
                              }
                            );
                          }
                        })
                    );
                  const unread = requested.filter(
                    (reference) =>
                      !cached.snapshots.has(
                        ConfigSyncReader.snapshotKey(reference)
                      )
                  );
                  const snapshots = unread.length
                    ? await ConfigSyncReader.snapshotPage(access.client, unread)
                    : {
                        snapshots: new Map<
                          string,
                          ConfigReadResponse | ConfigSyncApiError
                        >(),
                        remaining: [],
                      };
                  await access.guard.beforeCommit();
                  const parallelDirectories = new Map<string, string>();
                  const configRoot = this.options.settingsManager.getUserPath();
                  for (let index = 0; index < currentItems.length; index += 4)
                    await Promise.all(
                      currentItems
                        .slice(index, index + 4)
                        .map(async ({ item, reference }) => {
                          access.guard.assertCanCommit();
                          const key = ConfigSyncReader.snapshotKey(reference);
                          try {
                            let remote = cached.snapshots.get(key);
                            if (!remote) {
                              const snapshot = snapshots.snapshots.get(key);
                              if (
                                !snapshot ||
                                snapshot instanceof ConfigSyncApiError
                              )
                                return;
                              remote = readConfigRevision(
                                snapshot,
                                item,
                                item.pin
                              );
                            }
                            const target =
                              await workspace.parallelSkillDirectory({
                                item,
                                state: remote.state,
                                configRoot,
                              });
                            if (target) parallelDirectories.set(key, target);
                          } catch (error) {
                            // Eligibility must not turn an item-local failure into a failed page.
                            logWarn(
                              'Configuration installation will remain serialized',
                              { reason: getConfigSyncFailure(error).reason }
                            );
                          }
                        })
                    );
                  return {
                    ...snapshots,
                    cached: cached.snapshots,
                    parallelDirectories,
                  };
                } catch (error) {
                  access.guard.assertCanCommit();
                  if (
                    getConfigSyncFailure(error).reason !==
                    ConfigSyncFailureReason.ServerUpgradeRequired
                  )
                    throw error;
                  // Older Prem deployments still serve the admitted single-item read.
                  logWarn(
                    'Configuration batch reads unavailable; using individual reads',
                    {
                      reason: ConfigSyncFailureReason.ServerUpgradeRequired,
                    }
                  );
                  return undefined;
                }
              },
              { parentAccess }
            )
          : undefined;
        if (!page) useBatch = false;
        const deferred = new Set(
          page?.remaining.map(ConfigSyncReader.snapshotKey)
        );
        const pullItem = async ({
          item,
          reference,
          itemInstaller,
          parallelDirectory,
          signal,
        }: {
          item: ConfigFollow;
          reference: ConfigSnapshotReference;
          itemInstaller: ConfigItemInstaller;
          parallelDirectory?: string;
          signal?: AbortSignal;
        }): Promise<ConfigPullReport['items'][number]> => {
          const key = ConfigSyncReader.snapshotKey(reference);
          const progress: {
            phase: 'local' | 'read' | 'reconcile' | 'activate';
          } = {
            phase: 'local',
          };
          let receipt: ConfigPullReceipt | undefined;
          try {
            const outcome = await itemInstaller.apply<
              ConfigPullReport['items'][number]
            >(async (access, workspace) => {
              assertScope(workspace);
              access.guard.assertCanCommit();
              const observed = await this.observedFollow(item, workspace);
              progress.phase = 'read';
              let remote = page?.cached.get(key);
              if (!remote) {
                const snapshot = page
                  ? page.snapshots.get(key)
                  : await access.client.read(item.itemId, item.pin);
                if (!snapshot) throw new ConfigSyncApiError(404);
                if (snapshot instanceof ConfigSyncApiError) throw snapshot;
                remote = readConfigRevision(snapshot, item, item.pin);
              }
              if (!remote.state.isDeleted)
                assertValidConfigItem(item.category, remote.state.snapshot);
              const scopeHash = this.approvalScopeHash(access, workspace);
              const followHash = canonicalJsonStringify(item);
              const remoteHash = hashConfigState(remote.state);
              const sourceBinding = observed.source && {
                target: observed.source.target,
                filePath: observed.source.filePath,
              };
              const previous = completed.get(key);
              const guard = this.workingCommitGuard({
                item,
                source: observed.source,
                access,
                workspace,
              });
              if (
                parallelDirectory &&
                observed.kind === 'installed' &&
                observed.base.revision === remote.revision &&
                hashConfigState(observed.base.state) === remoteHash &&
                hashConfigState(observed.state) === remoteHash
              ) {
                await guard.beforeCommit();
                if (
                  await workspace.verifyPullReceipt(observed, {
                    directory: parallelDirectory,
                  })
                ) {
                  guard.assertCanCommit();
                  return {
                    kind: 'unchanged',
                    result: { itemId: item.itemId, status: 'unchanged' },
                  };
                }
              }
              if (
                previous &&
                previous.scopeHash === scopeHash &&
                previous.followHash === followHash &&
                previous.revision === remote.revision &&
                previous.remoteHash === remoteHash &&
                observed.kind === 'installed' &&
                observed.base.revision === remote.revision &&
                hashConfigState(observed.base.state) === remoteHash &&
                hashConfigState(observed.state) === previous.localHash &&
                canonicalJsonStringify(sourceBinding) ===
                  canonicalJsonStringify(previous.sourceBinding)
              ) {
                // Receipts skip completed work, not the current attempt's authorization.
                await guard.beforeCommit();
                if (
                  await workspace.verifyPullReceipt(
                    observed,
                    previous.destination
                  )
                ) {
                  guard.assertCanCommit();
                  return {
                    kind: 'unchanged',
                    result: {
                      itemId: item.itemId,
                      status: previous.unpublishedChanges
                        ? 'unpublished'
                        : 'unchanged',
                    },
                  };
                }
              }
              completed.delete(key);
              progress.phase = 'reconcile';
              const result = observed.state
                ? new ConfigSyncReader(access.client).reconcile(
                    { ...item, base: observed.base, local: observed.state },
                    remote,
                    item.pin
                  )
                : {
                    kind: 'pulled' as const,
                    remote,
                    state: remote.state,
                    needsLocalUpdate: !remote.state.isDeleted,
                    unpublishedChanges: false,
                  };
              if (result.kind === 'conflict')
                return {
                  kind: 'unchanged',
                  result: {
                    itemId: item.itemId,
                    status: 'conflict',
                    conflicts: result.conflicts,
                  },
                };
              progress.phase = 'activate';
              const plan = await workspace.planInstallation({
                observed,
                remote: result.remote,
                state: result.state,
                configRoot: this.options.settingsManager.getUserPath(),
              });
              if (parallelDirectory)
                workspace.assertParallelSkillPlan(plan, parallelDirectory);
              const destination = workspace.pullReceiptDestination(plan);
              if (destination)
                receipt = structuredClone({
                  scopeHash,
                  followHash,
                  revision: remote.revision,
                  remoteHash,
                  localHash: hashConfigState(result.state),
                  destination,
                  sourceBinding,
                  unpublishedChanges: result.unpublishedChanges,
                });
              return {
                kind: 'planned',
                plan,
                guard,
                result: {
                  itemId: item.itemId,
                  status: result.unpublishedChanges
                    ? 'unpublished'
                    : result.needsLocalUpdate
                      ? 'updated'
                      : 'unchanged',
                },
              };
            });
            if (outcome.kind === 'installed' && receipt)
              completed.set(key, receipt);
            if (
              outcome.kind === 'files-only' &&
              (outcome.failure.reason === ConfigSyncFailureReason.Expired ||
                outcome.failure.reason ===
                  ConfigSyncFailureReason.SettingsChanged)
            )
              throw new ConfigSyncError(
                outcome.failure.message,
                outcome.failure.reason
              );
            return outcome.kind === 'installed'
              ? outcome.result
              : {
                  itemId: item.itemId,
                  status: 'unavailable',
                  message: filesOnlyMessage(outcome.failure),
                };
          } catch (error) {
            completed.delete(key);
            if (
              signal?.aborted ||
              this.options.signal?.aborted ||
              Date.now() >= deadline
            )
              throw error;
            parentAccess.guard.assertCanCommit();
            if (error instanceof ConfigImportBlockedError) {
              logInfo(
                'Configuration import blocked; existing files preserved',
                {
                  reason: error.blockedReason,
                  processedCount: report.items.length,
                  totalCount,
                }
              );
              return {
                itemId: item.itemId,
                status: 'blocked',
                reason: error.blockedReason,
                destinationPath: error.destinationPath,
                message: error.message,
              };
            }
            const failure = getConfigSyncFailure(error);
            if (
              failure.reason === ConfigSyncFailureReason.ScopeChanged ||
              failure.reason === ConfigSyncFailureReason.SettingsChanged
            )
              throw error;
            // A child's deadline does not revoke the pull. Finish healthy items
            // before asking the existing retry owner to reopen the attempt.
            if (failure.reason === ConfigSyncFailureReason.Expired)
              retry.failure ??= failure;
            logWarn('Configuration pull retained its existing working copy', {
              reason: failure.reason,
              statusCode: failure.statusCode,
              phase: progress.phase,
              processedCount: report.items.length,
              totalCount,
            });
            return {
              itemId: item.itemId,
              status: 'unavailable',
              message:
                progress.phase === 'activate'
                  ? `Local installation did not complete. Review the local files before retrying. ${failure.message}`
                  : failure.message,
            };
          }
        };
        let cohort: {
          item: ConfigFollow;
          reference: ConfigSnapshotReference;
          directory: string;
        }[] = [];
        const usedDirectories = new Set<string>();
        const flush = async () => {
          if (!cohort.length) return;
          const selected = cohort;
          cohort = [];
          const controller = new AbortController();
          const concurrentInstaller = this.installer({
            deadline,
            signal: controller.signal,
            parentAccess,
            refreshSettings,
          });
          try {
            const outcomes = await Promise.allSettled(
              selected.map(
                async ({ item, reference, directory: parallelDirectory }) => {
                  try {
                    return await pullItem({
                      item,
                      reference,
                      parallelDirectory,
                      itemInstaller: concurrentInstaller,
                      signal: controller.signal,
                    });
                  } catch (error) {
                    controller.abort(error);
                    throw error;
                  }
                }
              )
            );
            if (controller.signal.aborted) throw controller.signal.reason;
            const results: ConfigPullReport['items'] = [];
            for (const outcome of outcomes) {
              if (outcome.status === 'rejected') throw outcome.reason;
              results.push(outcome.value);
            }
            recordResults(results);
          } finally {
            controller.abort();
          }
        };
        for (const { item, reference } of remaining.filter(
          (entry) =>
            !deferred.has(ConfigSyncReader.snapshotKey(entry.reference))
        )) {
          const target = page?.parallelDirectories.get(
            ConfigSyncReader.snapshotKey(reference)
          );
          if (!target || usedDirectories.has(target)) {
            await flush();
            recordResults([
              await pullItem({ item, reference, itemInstaller: installer }),
            ]);
            continue;
          }
          // Candidates are independent direct children of the same validated skill root.
          usedDirectories.add(target);
          cohort.push({ item, reference, directory: target });
          if (cohort.length === 4) await flush();
        }
        await flush();
        remaining = remaining.filter((entry) =>
          deferred.has(ConfigSyncReader.snapshotKey(entry.reference))
        );
      }
    }
    parentAccess.guard.assertCanCommit();
    if (retry.failure) {
      logWarn('Configuration Pull pass completed with timed-out items', {
        reason: retry.failure.reason,
        processedCount: report.items.length,
        totalCount,
        errorCount: report.items.filter((item) => item.status === 'unavailable')
          .length,
      });
      throw new ConfigSyncError(retry.failure.message, retry.failure.reason);
    }
    return report;
  }

  private workingCommitGuard(options: {
    item: ConfigFollow;
    source?: ConfigSourceObservation;
    access: ConfigAccess;
    workspace: ConfigSyncWorkspace;
    purpose?: ConfigPreviewPurpose;
    sources?: () => Promise<ConfigDiscoveredSource[]>;
  }): ConfigCommitGuard {
    const { item, source, access, workspace } = options;
    return {
      signal: access.guard.signal,
      beforeCommit: async () => {
        await access.guard.beforeCommit();
        access.guard.assertCanCommit();
        const followed = (
          await workspace.list(options.sources ? access.guard : undefined)
        ).find((entry) => entry.itemId === item.itemId);
        if (canonicalJsonStringify(followed) !== canonicalJsonStringify(item))
          throw new ConfigSyncError(
            'Configuration subscription changed during reconciliation',
            ConfigSyncFailureReason.LocalChanged
          );
        if (source) {
          const discovered = await options.sources?.();
          const observe = () =>
            this.sourceObservation(item, workspace, {
              purpose: options.purpose,
              discovered,
            });
          const current = await (options.sources
            ? waitForCloudOperation(observe(), access.guard.signal)
            : observe());
          if (
            canonicalJsonStringify(
              current
                ? {
                    target: item.source,
                    filePath: path.join(
                      current.location.directory,
                      ConfigRuntimeMetadataSchema.parse(
                        current.state.snapshot.metadata
                      ).entrypoint
                    ),
                    snapshot: current.state.snapshot,
                  }
                : undefined
            ) !== canonicalJsonStringify(source)
          )
            throw new ConfigSyncError(
              'Configuration source changed during reconciliation',
              ConfigSyncFailureReason.LocalChanged
            );
        }
      },
      assertCanCommit: () => {
        access.guard.assertCanCommit();
      },
    };
  }

  async history(itemId: string, beforeRevision?: string) {
    return await this.operation(
      ConfigAccessIntent.Publish,
      async (access) => await access.client.history(itemId, { beforeRevision })
    );
  }

  async isAvailable(): Promise<boolean> {
    const deadline = Math.min(Date.now() + 10_000, this.deadline);
    const signal = AbortSignal.any([
      AbortSignal.timeout(Math.max(0, deadline - Date.now())),
      ...(this.options.signal ? [this.options.signal] : []),
    ]);
    return await isConfigItemSyncAvailable({
      ...this.options,
      signal,
      deadline,
    });
  }

  async revision(itemId: string, revision: string) {
    return await this.operation(
      ConfigAccessIntent.Publish,
      async (access, workspace) => {
        const response = await access.client.read(itemId, revision);
        const remote = readConfigRevision(
          response,
          { itemId, category: response.item.category },
          revision
        );
        return {
          scopeHash: this.approvalScopeHash(access, workspace),
          item: response.item,
          remote,
          snapshotHash: hashConfigState(remote.state),
        };
      }
    );
  }

  async restore(
    request: Omit<Extract<ConfigHeadChange, { action: 'restore' }>, 'action'> &
      Pick<ConfigReviewDisplay, 'scopeHash'>
  ) {
    return await this.changeHead({ ...request, action: 'restore' });
  }

  async remove(
    request: Omit<Extract<ConfigHeadChange, { action: 'remove' }>, 'action'> &
      Pick<ConfigReviewDisplay, 'scopeHash'>
  ) {
    return await this.changeHead({ ...request, action: 'remove' });
  }

  private async changeHead(
    request: ConfigHeadChange & Pick<ConfigReviewDisplay, 'scopeHash'>
  ) {
    return await this.operation(
      ConfigAccessIntent.Publish,
      async (access, workspace) => {
        this.assertApprovalScope(request, access, workspace);
        const engine = new ConfigSyncEngine(access.client, async () => {
          await access.guard.beforeCommit();
          access.guard.assertCanCommit();
        });
        const result = await engine.changeHead(request);
        return { revision: result.revision };
      }
    );
  }

  async changeIdentity(
    operation: ConfigIdentityChange
  ): Promise<{ itemId: string }> {
    return await this.operation(ConfigAccessIntent.Publish, async (access) => {
      const source = (await this.sources()).find(
        (entry) => entry.candidate.sourceId === operation.sourceId
      );
      if (!source)
        throw new ConfigSyncError(
          'Configuration source changed; reload its identity',
          ConfigSyncFailureReason.LocalChanged
        );
      const identity = new ConfigSyncIdentity();
      const current = await identity.read(
        source.location,
        source.candidate.category
      );
      const expectedItemId = ConfigItemIdSchema.optional().parse(
        operation.expectedItemId
      );
      if (current?.itemId !== expectedItemId)
        throw new ConfigSyncError(
          'Configuration identity changed; reload before relinking',
          ConfigSyncFailureReason.LocalChanged
        );
      const itemId = ConfigItemIdSchema.parse(operation.itemId ?? randomUUID());
      const next = { itemId, category: source.candidate.category };
      if (operation.itemId)
        readConfigRevision(await access.client.read(itemId), next);
      if (operation.previousPath) {
        if (!source.location.bindingPath || !operation.itemId)
          throw new ConfigSyncError(
            'A loose-file rename needs its previous binding and UUID',
            ConfigSyncFailureReason.InvalidInput
          );
        await identity.rename({
          directory: source.location.directory,
          fromPath: operation.previousPath,
          toPath: source.location.bindingPath,
          expected: next,
          guard: access.guard,
        });
      } else {
        await identity.relink({
          location: source.location,
          identity: next,
          expected: current,
          guard: access.guard,
        });
      }
      return { itemId };
    });
  }

  /** Conflict choices update working bytes only. A later, separately reviewed Publish may upload them. */
  async resolve(options: ConfigResolveRequest): Promise<void> {
    const outcome = await this.installer().apply<void>(
      async (access, workspace) => {
        this.assertApprovalScope(options, access, workspace);
        const local = await this.local(
          { kind: 'followed', itemId: options.itemId },
          workspace
        );
        const remote = readConfigRevision(
          await access.client.read(options.itemId, local.item.pin),
          local.item,
          local.item.pin
        );
        if (
          local.item.pin !== options.pin ||
          remote.revision !== options.expectedRevision ||
          hashConfigState(local.state) !== options.localHash
        )
          throw new ConfigSyncError(
            'Configuration conflict changed; reload before resolving',
            ConfigSyncFailureReason.LocalChanged
          );
        const { resolution } = options;
        let state: ConfigItemState;
        switch (resolution.kind) {
          case 'local':
            state = local.state;
            break;
          case 'remote':
            state = remote.state;
            break;
          case 'edited':
            state = resolution.snapshot;
            break;
          default:
            assertNever(resolution);
        }
        if (local.kind === 'source')
          throw new ConfigSyncError(
            'Resolution requires a followed item',
            ConfigSyncFailureReason.InvalidInput
          );
        const plan = await workspace.planInstallation({
          observed: local,
          remote,
          state,
          configRoot: this.options.settingsManager.getUserPath(),
        });
        return {
          kind: 'planned',
          plan,
          result: undefined,
          guard: this.workingCommitGuard({
            item: local.item,
            source: local.source,
            access,
            workspace,
          }),
        };
      }
    );
    if (outcome.kind === 'files-only')
      throw new ConfigSyncError(
        filesOnlyMessage(outcome.failure),
        outcome.failure.reason
      );
  }
}

/** Build user configuration operations with canonical storage and discovery. The caller owns the settings manager's lifetime. */
export function createUserConfigItems(
  options: UserConfigItemsOptions
): ConfigItemManager {
  const { discoverInstructions, ...scope } = options;
  return new ConfigItemManager({
    ...scope,
    level: 'user',
    root: getFactoryHomeOperationalPath('state', 'config-sync'),
    sources: (signal) =>
      new ConfigSyncSources({
        manager: scope.settingsManager,
        cwd: scope.cwd,
        level: 'user',
        instructions: () => discoverInstructions(scope.cwd),
      }).openCaptureScope(signal),
  });
}
