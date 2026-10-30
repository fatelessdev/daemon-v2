import { MetaError } from '@factory/common/errors';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { ConfigSyncReader } from './ConfigSyncReader';
import { CONFIG_SYNC_MAX_WRITE_ATTEMPTS } from './constants';
import { ConfigConflictReason } from './enums';
import { ConfigSyncApiError, ConfigSyncError } from './errors';
import { mergeConfigItem } from './merge';
import {
  copyConfigSyncInput,
  equalConfigStates,
  hashConfigState,
  readConfigRevision,
} from './utils';
import { assertValidConfigItem } from './validation';

import type {
  ConfigMergeBase,
  ConfigHeadChange,
  ConfigPublicationGuard,
  ConfigSyncInput,
  ConfigSyncResult,
  ConfigSyncTransport,
} from './types';
import type {
  ConfigCreateRequest,
  ConfigWriteResponse,
} from '@factory/common/api/config-sync';

function synchronized(
  input: ConfigSyncInput,
  remote: ConfigMergeBase
): ConfigSyncResult {
  if (!remote.state.isDeleted)
    assertValidConfigItem(input.category, remote.state.snapshot);
  return {
    kind: 'synchronized',
    revision: remote.revision,
    state: remote.state,
    needsLocalUpdate: !equalConfigStates(input.local, remote.state),
  };
}

function mayHaveCommitted(error: unknown): boolean {
  return (
    error instanceof ConfigSyncApiError &&
    (error.status === undefined || error.status === 408 || error.status >= 500)
  );
}

function verifyWrite(
  result: ConfigWriteResponse,
  itemId: string,
  revision: string
): void {
  if (result.itemId !== itemId || result.revision !== revision) {
    throw new ConfigSyncApiError(502);
  }
}

/** Explicit publication only. It never installs files or advances an installation's base. */
export class ConfigSyncEngine extends ConfigSyncReader {
  private readonly client: ConfigSyncTransport;

  constructor(
    client: ConfigSyncTransport,
    private readonly beforeWrite?: ConfigPublicationGuard
  ) {
    super(client);
    this.client = client;
  }

  /** Creation is distinct from replacement; retries keep the chosen UUID and full original snapshot. */
  async create(request: ConfigCreateRequest): Promise<ConfigSyncResult> {
    const input = copyConfigSyncInput({
      itemId: request.itemId,
      category: request.category,
      local: { isDeleted: false, snapshot: request.snapshot },
    });
    if (input.local.isDeleted)
      throw new MetaError('Cannot create a deleted configuration');
    const snapshot = input.local.snapshot;
    assertValidConfigItem(input.category, snapshot);
    try {
      await this.beforeWrite?.({ state: input.local });
      const result = await this.client.create({
        itemId: input.itemId,
        category: input.category,
        snapshot,
      });
      verifyWrite(result, input.itemId, '1');
      return synchronized(input, {
        revision: result.revision,
        state: input.local,
      });
    } catch (error) {
      if (
        !mayHaveCommitted(error) &&
        !(error instanceof ConfigSyncApiError && error.status === 409)
      ) {
        throw error;
      }
      logWarn('Configuration creation requires reconciliation', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      const observed = await this.observeAfterWrite(input);
      if (
        observed.kind === 'missing' &&
        error instanceof ConfigSyncApiError &&
        error.status === 409
      ) {
        // A hidden UUID collision cannot be resolved by replaying creation.
        return {
          kind: 'conflict',
          conflicts: [{ reason: ConfigConflictReason.ItemExists }],
          input,
        };
      }
      if (observed.kind !== 'observed') return { kind: 'retry', input };
      const { remote } = observed;
      if (equalConfigStates(input.local, remote.state)) {
        return synchronized(input, remote);
      }
      return {
        kind: 'conflict',
        conflicts: [{ reason: ConfigConflictReason.ItemExists }],
        input,
        remote,
      };
    }
  }

  private async observeAfterWrite(
    input: Pick<ConfigSyncInput, 'itemId' | 'category'>
  ): Promise<
    | {
        kind: 'observed';
        remote: ConfigMergeBase;
      }
    | { kind: 'missing' | 'unavailable' }
  > {
    try {
      const response = await this.client.read(input.itemId);
      return {
        kind: 'observed',
        remote: readConfigRevision(response, input),
      };
    } catch (error) {
      const missing =
        error instanceof ConfigSyncApiError &&
        (error.status === 404 || error.status === 410);
      if (mayHaveCommitted(error) || missing) {
        logWarn('Configuration head is unavailable after publication', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return { kind: missing ? 'missing' : 'unavailable' };
      }
      throw error;
    }
  }

  /** Recompute every stale-head attempt from the preserved local input and shared baseline. */
  async publish(request: ConfigSyncInput): Promise<ConfigSyncResult> {
    const input = copyConfigSyncInput(request);
    if (!input.local.isDeleted)
      assertValidConfigItem(input.category, input.local.snapshot);
    let remote = readConfigRevision(
      await this.client.read(input.itemId),
      input
    );
    if (equalConfigStates(input.local, remote.state))
      return synchronized(input, remote);
    const base = this.base(input, remote);
    if (!base) {
      return {
        kind: 'conflict',
        conflicts: [{ reason: ConfigConflictReason.BaseExpired }],
        input,
        remote,
      };
    }
    for (let attempt = 0; attempt < CONFIG_SYNC_MAX_WRITE_ATTEMPTS; attempt++) {
      if (BigInt(remote.revision) < BigInt(base.revision)) {
        throw new MetaError(
          'Remote configuration head precedes the installation base'
        );
      }
      const merge = mergeConfigItem({
        category: input.category,
        base: base.state,
        local: input.local,
        remote: remote.state,
      });
      if (merge.kind === 'conflict') {
        return { kind: 'conflict', conflicts: merge.conflicts, input, remote };
      }
      const desired = merge.state;
      if (equalConfigStates(desired, remote.state))
        return synchronized(input, remote);
      if (remote.state.isDeleted && !desired.isDeleted) {
        return {
          kind: 'conflict',
          conflicts: [{ reason: ConfigConflictReason.RemoteDeleted }],
          input,
          remote,
        };
      }
      try {
        await this.beforeWrite?.({
          state: desired,
          expectedRevision: remote.revision,
        });
        const result = desired.isDeleted
          ? await this.client.remove(input.itemId, {
              expectedRevision: remote.revision,
            })
          : await this.client.publish(input.itemId, {
              expectedRevision: remote.revision,
              snapshot: desired.snapshot,
              baseRevision: base.revision,
              mergeInputHashes: {
                local: hashConfigState(input.local),
                remote: hashConfigState(remote.state),
              },
            });
        verifyWrite(
          result,
          input.itemId,
          (BigInt(remote.revision) + BigInt(1)).toString()
        );
        return synchronized(input, {
          revision: result.revision,
          state: desired,
        });
      } catch (error) {
        if (
          error instanceof ConfigSyncApiError &&
          (error.status === 404 || error.status === 410)
        ) {
          return {
            kind: 'conflict',
            conflicts: [{ reason: ConfigConflictReason.BaseExpired }],
            input,
            remote,
          };
        }
        const stale =
          error instanceof ConfigSyncApiError &&
          error.status === 409 &&
          (error.conflict?.reason === 'head-moved' ||
            error.conflict?.reason === 'item-deleted');
        if (!stale && !mayHaveCommitted(error)) throw error;
        logWarn('Configuration publication requires reconciliation', {
          errorName: error instanceof Error ? error.name : typeof error,
          reason: stale ? 'head_moved' : 'uncertain_write',
        });
        const observed = await this.observeAfterWrite(input);
        if (observed.kind !== 'observed') return { kind: 'retry', input };
        if (equalConfigStates(desired, observed.remote.state))
          return synchronized(input, observed.remote);
        if (mayHaveCommitted(error)) {
          // Rereading an unchanged head does not prove a timed-out request
          // stopped. A subsequent explicit Publish can safely try the same CAS.
          return { kind: 'retry', input, remote: observed.remote };
        }
        remote = observed.remote;
      }
    }
    return { kind: 'retry', input, remote };
  }

  /** Replace only the reviewed head. Uncertain outcomes are observed, never replayed. */
  async changeHead(operation: ConfigHeadChange): Promise<ConfigWriteResponse> {
    const head = await this.client.read(operation.itemId);
    if (head.item.revision !== operation.expectedRevision)
      throw new ConfigSyncError(
        'Remote head changed; review the action again',
        ConfigSyncFailureReason.RemoteChanged
      );
    const selected =
      operation.action === 'restore'
        ? await this.client.read(operation.itemId, operation.sourceRevision)
        : head;
    const remote = readConfigRevision(
      selected,
      { itemId: operation.itemId, category: head.item.category },
      operation.action === 'restore' ? operation.sourceRevision : undefined
    );
    if (hashConfigState(remote.state) !== operation.snapshotHash)
      throw new ConfigSyncError(
        'Selected revision changed; review the action again',
        ConfigSyncFailureReason.RemoteChanged
      );
    const desired =
      operation.action === 'remove'
        ? { isDeleted: true as const }
        : remote.state;
    await this.beforeWrite?.({
      state: desired,
      expectedRevision: operation.expectedRevision,
    });
    try {
      const result =
        operation.action === 'restore'
          ? await this.client.restore(operation.itemId, {
              expectedRevision: operation.expectedRevision,
              sourceRevision: operation.sourceRevision,
            })
          : await this.client.remove(operation.itemId, {
              expectedRevision: operation.expectedRevision,
            });
      verifyWrite(
        result,
        operation.itemId,
        (BigInt(operation.expectedRevision) + BigInt(1)).toString()
      );
      return result;
    } catch (error) {
      if (!mayHaveCommitted(error)) throw error;
      const observed = await this.observeAfterWrite({
        itemId: operation.itemId,
        category: head.item.category,
      });
      if (
        observed.kind === 'observed' &&
        BigInt(observed.remote.revision) > BigInt(operation.expectedRevision) &&
        equalConfigStates(observed.remote.state, desired)
      )
        return {
          itemId: operation.itemId,
          revision: observed.remote.revision,
        };
      throw new ConfigSyncError(
        'Publication could not be confirmed; refresh history before retrying',
        ConfigSyncFailureReason.RequestFailed
      );
    }
  }
}
