import {
  CONFIG_SYNC_MAX_BATCH_ITEMS,
  CONFIG_SYNC_MAX_BATCH_FILES,
  CONFIG_SYNC_MAX_REQUEST_BYTES,
  ConfigBatchPublishRequestSchema,
  ConfigBatchPublicationSchema,
} from '@factory/common/api/config-sync';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { ConfigSyncReader } from './ConfigSyncReader';
import { ConfigSyncApiError, ConfigSyncError } from './errors';
import { getConfigSyncFailure, hashConfigState } from './utils';

import type { ConfigPublication } from './ConfigPublication';
import type {
  ConfigBatchApproval,
  ConfigBatchOutcome,
  ConfigPreparedPublication,
  ConfigPublicationContext,
  ConfigPublicationResponse,
} from './types';
import type {
  ConfigBatchPublication,
  ConfigPublishRequest,
} from '@factory/common/api/config-sync';

/** Grouping and response correlation only; ConfigPublication owns local commit policy. */
export class ConfigPublicationBatch {
  private readonly context: ConfigPublicationContext;

  private readonly publication: ConfigPublication;

  constructor(
    context: ConfigPublicationContext,
    publication: ConfigPublication
  ) {
    this.context = context;
    this.publication = publication;
  }

  async publish(
    approvals: ConfigBatchApproval[],
    results: ConfigBatchOutcome['results']
  ): Promise<void> {
    const { access } = this.context;
    for (const approval of approvals) this.publication.assertScope(approval);
    const snapshots = await ConfigSyncReader.snapshots(
      access.client,
      approvals.flatMap((approval) =>
        approval.expectedRevision
          ? [{ itemId: approval.itemId, revision: approval.expectedRevision }]
          : []
      )
    );
    const discovered = await this.context.sources();
    const pending: {
      entry: ConfigPreparedPublication;
      request: ConfigBatchPublication;
    }[] = [];
    const failed = (itemId: string, error: unknown) => {
      access.guard.assertCanCommit();
      results.push({
        itemId,
        status: 'failed',
        message: getConfigSyncFailure(error).message,
      });
    };
    const unconfirmed = (
      entry: ConfigPreparedPublication,
      message = 'Publication could not be confirmed. Refresh before publishing again.'
    ): ConfigPublicationResponse<ConfigBatchOutcome['results'][number]> => ({
      entry,
      outcome: { itemId: entry.approval.itemId, status: 'failed', message },
    });
    for (const approval of approvals) {
      try {
        if (approval.candidate.isDeleted)
          throw new ConfigSyncError(
            'Publication requires a live snapshot',
            ConfigSyncFailureReason.InvalidInput
          );
        const local = await this.context.observe(approval, discovered);
        let candidate = local.state;
        let remoteHash: string | undefined;
        if (approval.expectedRevision) {
          if (
            local.base &&
            BigInt(local.base.revision) > BigInt(approval.expectedRevision)
          )
            throw new ConfigSyncError(
              'Configuration checkpoint advanced after review',
              ConfigSyncFailureReason.RemoteChanged
            );
          const snapshot = snapshots.get(
            `${approval.itemId}:${approval.expectedRevision}`
          );
          if (!snapshot) throw new ConfigSyncApiError(404);
          if (snapshot instanceof ConfigSyncApiError) throw snapshot;
          // Reuse canonical reconciliation against the reviewed immutable revision.
          // Wire candidate bytes and merge provenance are not publication authority.
          const reconciled = await new ConfigSyncReader({
            read: async () => snapshot,
          }).pull(
            { ...local.item, local: local.state, base: local.base },
            approval.expectedRevision
          );
          if (reconciled.kind !== 'pulled')
            throw new ConfigSyncError(
              'Configuration changed after preview; review it before publishing',
              ConfigSyncFailureReason.LocalChanged
            );
          candidate = reconciled.state;
          remoteHash = hashConfigState(reconciled.remote.state);
        } else if (local.base) {
          throw new ConfigSyncError(
            'Configuration publication is missing its reviewed cloud revision',
            ConfigSyncFailureReason.RemoteChanged
          );
        }
        const entry = await this.publication.prepare(
          approval,
          candidate,
          local
        );
        if (entry.candidate.isDeleted)
          throw new ConfigSyncError(
            'Publication requires a live snapshot',
            ConfigSyncFailureReason.InvalidInput
          );
        let request: ConfigBatchPublication;
        if (approval.expectedRevision) {
          const publication: ConfigPublishRequest = {
            expectedRevision: approval.expectedRevision,
            snapshot: entry.candidate.snapshot,
          };
          if (local.base && remoteHash) {
            publication.baseRevision = local.base.revision;
            publication.mergeInputHashes = {
              local: hashConfigState(local.state),
              remote: remoteHash,
            };
          }
          request = { kind: 'publish', itemId: approval.itemId, publication };
        } else {
          request = {
            kind: 'create',
            itemId: approval.itemId,
            category: entry.local.item.category,
            snapshot: entry.candidate.snapshot,
          };
        }
        pending.push({
          entry,
          request: ConfigBatchPublicationSchema.parse(request),
        });
      } catch (error) {
        logWarn('Configuration batch approval could not be prepared', {
          reason: getConfigSyncFailure(error).reason,
          phase: 'publish',
        });
        failed(approval.itemId, error);
      }
    }
    while (pending.length) {
      const batch: typeof pending = [];
      let bytes = 12;
      let files = 0;
      while (batch.length < CONFIG_SYNC_MAX_BATCH_ITEMS) {
        const next = pending[0];
        if (!next) break;
        const itemBytes = Buffer.byteLength(JSON.stringify(next.request)) + 1;
        const itemFiles = (
          next.request.kind === 'create'
            ? next.request.snapshot
            : next.request.publication.snapshot
        ).files.length;
        if (
          batch.length &&
          (bytes + itemBytes > CONFIG_SYNC_MAX_REQUEST_BYTES ||
            files + itemFiles > CONFIG_SYNC_MAX_BATCH_FILES)
        )
          break;
        batch.push(pending.shift()!);
        bytes += itemBytes;
        files += itemFiles;
      }
      const requests = new Map(
        batch.map(({ entry, request }) => [entry, request])
      );
      await this.publication.commit<ConfigBatchOutcome['results'][number]>(
        batch.map(({ entry }) => entry),
        {
          reject: (entry, error) => failed(entry.approval.itemId, error),
          record: (outcome) => results.push(outcome),
          recover: (outcome) => {
            outcome.message = `${outcome.status === 'published' ? 'Published.' : 'Already published; no changes.'} Local checkpoint could not be updated; refresh before publishing again.`;
          },
          acknowledged: (outcome) => {
            outcome.message =
              outcome.status === 'published'
                ? 'Published.'
                : 'Already published; no changes.';
          },
          write: async (ready) => {
            const request = ConfigBatchPublishRequestSchema.parse({
              items: ready.map((entry) => requests.get(entry)),
            });
            let response;
            try {
              response = await access.client.publishBatch(request);
            } catch (error) {
              // A lost response may follow a commit. Never replay a batch automatically.
              logWarn(
                'Configuration batch publication could not be confirmed',
                { reason: getConfigSyncFailure(error).reason, phase: 'publish' }
              );
              return ready.map((entry) =>
                unconfirmed(entry, getConfigSyncFailure(error).message)
              );
            }
            const byId = new Map(
              response.results.map((result) => [result.itemId, result])
            );
            if (
              byId.size !== response.results.length ||
              response.results.some(
                (result) =>
                  !ready.some(
                    (entry) => entry.approval.itemId === result.itemId
                  )
              )
            )
              throw new ConfigSyncApiError(502);
            return ready.map((entry) => {
              const itemId = entry.approval.itemId;
              const result = byId.get(itemId);
              if (!result) return unconfirmed(entry);
              if (result.kind === 'conflict' || result.kind === 'unavailable')
                return {
                  entry,
                  outcome: {
                    itemId,
                    status: 'conflict',
                    message:
                      'The cloud configuration changed. Refresh and review it before publishing.',
                  },
                };
              let revision = '1';
              if (entry.approval.expectedRevision) {
                revision = entry.approval.expectedRevision;
                if (result.kind !== 'unchanged')
                  revision = (BigInt(revision) + BigInt(1)).toString();
              }
              if (result.revision !== revision) return unconfirmed(entry);
              return {
                entry,
                remote: { revision: result.revision, state: entry.candidate },
                outcome: {
                  itemId,
                  status:
                    result.kind === 'published' ? 'published' : 'unchanged',
                  message:
                    result.kind === 'published'
                      ? 'Published.'
                      : 'Already published; no changes.',
                },
              };
            });
          },
        }
      );
    }
  }
}
