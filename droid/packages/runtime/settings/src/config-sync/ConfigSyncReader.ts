import {
  CONFIG_SYNC_MAX_BATCH_ITEMS,
  ConfigRevisionSchema,
} from '@factory/common/api/config-sync';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { canonicalJsonStringify } from '@factory/utils/json';

import { ConfigConflictReason } from './enums';
import { ConfigSyncApiError, ConfigSyncError } from './errors';
import { mergeConfigItem } from './merge';
import {
  copyConfigSyncInput,
  equalConfigStates,
  readConfigRevision,
} from './utils';
import { assertValidConfigItem, validateConfigItem } from './validation';

import type { ConfigSyncClient } from './ConfigSyncClient';
import type {
  ConfigBaseRecord,
  ConfigFollow,
  ConfigMergeBase,
  ConfigPullResult,
  ConfigSyncInput,
  ConfigSyncReadTransport,
} from './types';
import type {
  ConfigItemSummary,
  ConfigReadResponse,
  ConfigSnapshotReference,
} from '@factory/common/api/config-sync';

/** Read-only reconciliation for session initialization, previews, and explicit pulls. */
export class ConfigSyncReader {
  private readonly reader: ConfigSyncReadTransport;

  constructor(reader: ConfigSyncReadTransport) {
    this.reader = reader;
  }

  /** One cache/correlation key for UUID aliases and explicit revisions. */
  static snapshotKey(reference: ConfigSnapshotReference): string {
    return `${reference.itemId.toLowerCase()}:${reference.revision ?? 'head'}`;
  }

  /** Reuse a validated installed base only when the fresh catalog head and page budget permit it. */
  static retainedSnapshot({
    item,
    head,
    record,
    remainingBytes,
  }: {
    item: ConfigFollow;
    head: ConfigItemSummary | undefined;
    record: ConfigBaseRecord;
    remainingBytes: number;
  }): { snapshot: ConfigMergeBase; bytes: number } | undefined {
    // An omitted head is not evidence of absence or permission to reuse.
    // Pins and source-bound items retain their explicit read path.
    if (
      item.source ||
      item.pin !== undefined ||
      head?.isDeleted !== false ||
      head.category !== item.category ||
      record.revision !== head.revision ||
      !ConfigRevisionSchema.safeParse(record.revision).success ||
      !record.working ||
      record.pendingActivation ||
      record.state.isDeleted ||
      canonicalJsonStringify(record.state.snapshot.metadata) !==
        canonicalJsonStringify(head.metadata)
    )
      return undefined;
    assertValidConfigItem(item.category, record.state.snapshot);
    const snapshot = { revision: record.revision, state: record.state };
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    return bytes <= remainingBytes ? { snapshot, bytes } : undefined;
  }

  /** Correlate one byte-bounded response without retaining earlier payload pages. */
  static async snapshotPage(
    client: ConfigSyncClient,
    requested: ConfigSnapshotReference[]
  ) {
    const page = await client.readBatch({ items: requested });
    const key = ConfigSyncReader.snapshotKey;
    const requestedKeys = new Set(requested.map(key));
    const completed = new Set<string>();
    const snapshots = new Map<
      string,
      ConfigReadResponse | ConfigSyncApiError
    >();
    const accept = (reference: ConfigSnapshotReference) => {
      const id = key(reference);
      if (!requestedKeys.has(id) || completed.has(id))
        throw new ConfigSyncApiError(502);
      completed.add(id);
      return id;
    };
    for (const reference of page.missing) accept(reference);
    for (const reference of page.unavailable ?? [])
      snapshots.set(accept(reference), new ConfigSyncApiError(502));
    for (const snapshot of page.items) {
      const revisionKey = key({
        itemId: snapshot.item.itemId,
        revision: snapshot.snapshot.revision,
      });
      const references = requested.filter(
        (reference) =>
          key({
            ...reference,
            revision: reference.revision ?? snapshot.item.revision,
          }) === revisionKey
      );
      if (!references.length) throw new ConfigSyncApiError(502);
      for (const reference of references) accept(reference);
      snapshots.set(revisionKey, snapshot);
      if (snapshot.snapshot.revision === snapshot.item.revision)
        snapshots.set(key({ itemId: snapshot.item.itemId }), snapshot);
    }
    const deferred = new Set<string>();
    for (const reference of page.remaining) {
      const id = key(reference);
      if (!requestedKeys.has(id) || completed.has(id) || deferred.has(id))
        throw new ConfigSyncApiError(502);
      deferred.add(id);
    }
    if (
      !completed.size ||
      completed.size + deferred.size !== requestedKeys.size
    )
      throw new ConfigSyncApiError(502);
    return { snapshots, remaining: page.remaining };
  }

  /** Missing references are absent; unavailable references retain an error value. */
  static async snapshots(
    client: ConfigSyncClient,
    requested: ConfigSnapshotReference[]
  ): Promise<Map<string, ConfigReadResponse | ConfigSyncApiError>> {
    const snapshots = new Map<
      string,
      ConfigReadResponse | ConfigSyncApiError
    >();
    for (
      let offset = 0;
      offset < requested.length;
      offset += CONFIG_SYNC_MAX_BATCH_ITEMS
    ) {
      let remaining = requested.slice(
        offset,
        offset + CONFIG_SYNC_MAX_BATCH_ITEMS
      );
      while (remaining.length) {
        const page = await ConfigSyncReader.snapshotPage(client, remaining);
        for (const [key, snapshot] of page.snapshots)
          snapshots.set(key, snapshot);
        remaining = page.remaining;
      }
    }
    return snapshots;
  }

  protected base(
    input: ConfigSyncInput,
    remote: ConfigMergeBase,
    selectedRevision?: string
  ): ConfigMergeBase | undefined {
    if (!input.base) return undefined;
    if (
      BigInt(input.base.revision) > BigInt(remote.revision) &&
      selectedRevision !== remote.revision
    ) {
      throw new ConfigSyncError(
        'Remote configuration head precedes the installation base',
        ConfigSyncFailureReason.InvalidPayload
      );
    }
    return input.base;
  }

  /** Reconcile the head, or an explicitly selected revision, without uploading either. */
  async pull(
    request: ConfigSyncInput,
    revision?: string
  ): Promise<ConfigPullResult> {
    if (
      revision !== undefined &&
      !ConfigRevisionSchema.safeParse(revision).success
    )
      throw new ConfigSyncError(
        'Invalid configuration revision',
        ConfigSyncFailureReason.InvalidInput
      );
    const input = copyConfigSyncInput(request);
    const remote = readConfigRevision(
      await this.reader.read(input.itemId, revision),
      input,
      revision
    );
    return this.reconcile(input, remote, revision);
  }

  /** Reconcile a validated downloaded or retained revision through the same merge rules. */
  reconcile(
    request: ConfigSyncInput,
    remote: ConfigMergeBase,
    revision?: string
  ): ConfigPullResult {
    const input = copyConfigSyncInput(request);
    if (!remote.state.isDeleted)
      assertValidConfigItem(input.category, remote.state.snapshot);
    const conflicts = input.local.isDeleted
      ? []
      : validateConfigItem(input.category, input.local.snapshot);
    if (conflicts.length > 0)
      return { kind: 'conflict', conflicts, input, remote };
    let state = remote.state;
    if (!equalConfigStates(input.local, remote.state)) {
      const base = this.base(input, remote, revision);
      if (!base) {
        return {
          kind: 'conflict',
          conflicts: [{ reason: ConfigConflictReason.BaseExpired }],
          input,
          remote,
        };
      }
      const merge = mergeConfigItem({
        category: input.category,
        base: base.state,
        local: input.local,
        remote: remote.state,
      });
      if (merge.kind === 'conflict')
        return { kind: 'conflict', conflicts: merge.conflicts, input, remote };
      state = merge.state;
    }
    return {
      kind: 'pulled',
      remote,
      state,
      needsLocalUpdate: !equalConfigStates(input.local, state),
      unpublishedChanges: !equalConfigStates(remote.state, state),
    };
  }
}
