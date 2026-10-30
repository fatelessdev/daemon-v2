import { ConfigItemCategory } from '@factory/common/api/config-sync';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { ConfigSyncIdentity } from './ConfigSyncIdentity';
import { ConfigSyncError } from './errors';
import {
  equalConfigStates,
  getConfigSyncFailure,
  hashConfigState,
  parseConfigSnapshot,
} from './utils';
import { assertValidConfigItem } from './validation';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';

import type {
  ConfigDiscoveredSource,
  ConfigItemState,
  ConfigMergeBase,
  ConfigPublishApproval,
  ConfigPreparedPublication,
  ConfigPublicationContext,
  ConfigPublicationResponse,
} from './types';

type PublicationAdapter<T> = {
  write: (
    ready: ConfigPreparedPublication[]
  ) => Promise<ConfigPublicationResponse<T>[]>;
  reject: (entry: ConfigPreparedPublication, error: unknown) => void;
  /** Register the outcome before any asynchronous checkpoint work. */
  record: (outcome: T) => void;
  recover: (outcome: T) => void;
  /** Restore existing success semantics only after a canonical durable write. */
  acknowledged?: (outcome: T) => void;
};

/** One owner sequences reviewed local state, cloud confirmation, and checkpoint recovery. */
export class ConfigPublication {
  private readonly pendingRecovery = new Set<() => void>();

  private readonly pendingWrites = new Set<Promise<unknown>>();

  private stopped = false;

  private readonly context: ConfigPublicationContext;

  constructor(context: ConfigPublicationContext) {
    this.context = context;
  }

  private assertActive(): void {
    if (this.stopped || this.context.access.guard.signal.aborted)
      throw new ConfigSyncError(
        'Configuration publication stopped',
        ConfigSyncFailureReason.Expired
      );
    this.context.access.guard.assertCanCommit();
  }

  private ownWrite<T>(action: () => Promise<T>): Promise<T> {
    this.assertActive();
    const pending = action().finally(() => this.pendingWrites.delete(pending));
    this.pendingWrites.add(pending);
    return pending;
  }

  /** Abort authority first, then join entered mutations and their terminal bookkeeping. */
  async stopAndDrain(): Promise<void> {
    this.stopped = true;
    this.recover();
    await Promise.allSettled([...this.pendingWrites]);
    // A cloud response arriving during the drain may register more confirmed outcomes.
    this.recover();
  }

  assertScope(approval: ConfigPublishApproval): void {
    if (approval.scopeHash !== this.context.scopeHash)
      throw new ConfigSyncError(
        'Configuration approval scope changed. Refresh and review before publishing.',
        ConfigSyncFailureReason.ScopeChanged
      );
  }

  async prepare(
    input: ConfigPublishApproval,
    state: ConfigItemState,
    observed?: ConfigPreparedPublication['local']
  ): Promise<ConfigPreparedPublication> {
    const approval = structuredClone(input);
    this.assertScope(approval);
    const candidate: ConfigItemState = state.isDeleted
      ? { isDeleted: true }
      : { isDeleted: false, snapshot: parseConfigSnapshot(state.snapshot) };
    // Reuse only operation-owned state; commit still observes afresh before writing.
    const local = observed ?? (await this.context.observe(approval));
    this.assertActive();
    const entry = { approval, candidate, local };
    this.assertApproved(entry, local);
    if (!candidate.isDeleted)
      assertValidConfigItem(local.item.category, candidate.snapshot);
    return entry;
  }

  private assertApproved(
    entry: ConfigPreparedPublication,
    current: ConfigPreparedPublication['local']
  ): void {
    if (
      current.item.itemId !== entry.approval.itemId ||
      current.item.category !== entry.local.item.category ||
      hashConfigState(current.state) !== entry.approval.localHash ||
      hashConfigState(entry.candidate) !== entry.approval.candidateHash
    )
      throw new ConfigSyncError(
        'Configuration changed after preview; review it before publishing',
        ConfigSyncFailureReason.LocalChanged
      );
  }

  private finalCheck(
    current: ConfigPreparedPublication['local'],
    discovered: ConfigDiscoveredSource[]
  ): () => void {
    let sourceId: string | undefined;
    if (current.kind === 'source') {
      sourceId = discovered.find(
        (source) =>
          source.location.directory === current.location.directory &&
          source.location.bindingPath === current.location.bindingPath
      )?.candidate.sourceId;
    } else if (current.source) {
      sourceId = current.source.target.sourceId;
    } else if (current.kind === 'installed') {
      sourceId = discovered.find((source) =>
        this.context.workspace.matchesInstalledSource(
          current.installation,
          source.location
        )
      )?.candidate.sourceId;
    }
    const source = sourceId
      ? discovered.find((entry) => entry.candidate.sourceId === sourceId)
      : undefined;
    if (
      (current.kind === 'source' ||
        current.kind === 'never-installed' ||
        current.kind === 'installed' ||
        current.source) &&
      !source
    )
      throw new ConfigSyncError(
        'Configuration source changed',
        ConfigSyncFailureReason.LocalChanged
      );
    if (source?.candidate.issue || source?.candidate.skipReason)
      throw new ConfigSyncError(
        'Configuration source is no longer publishable',
        ConfigSyncFailureReason.LocalChanged
      );
    return () => {
      this.context.access.guard.assertCanCommit();
      if (source && !current.state.isDeleted) {
        new ConfigSyncIdentity().assertMatches(source.location, current.item);
        source.capture.assertUnchanged(
          source.selection.sourceId,
          current.state.snapshot
        );
      }
      if (current.kind !== 'source') {
        this.context.workspace.assertObservationUnchanged(current.installation);
      }
    };
  }

  /** Scalar engines call this again at their actual write, after reconciliation/readback. */
  async validate(
    entry: ConfigPreparedPublication,
    state: ConfigItemState,
    expectedRevision?: string
  ): Promise<void> {
    if (
      expectedRevision !== entry.approval.expectedRevision ||
      !equalConfigStates(state, entry.candidate)
    )
      throw new ConfigSyncError(
        'Remote head changed; review publication again',
        ConfigSyncFailureReason.RemoteChanged
      );
    await waitForCloudOperation(
      this.context.access.guard.beforeCommit(),
      this.context.access.guard.signal
    );
    this.assertActive();
    const discovered = await this.context.sources();
    const current = await this.context.observe(entry.approval, discovered);
    this.assertApproved(entry, current);
    this.finalCheck(current, discovered)();
  }

  async commit<T>(
    entries: ConfigPreparedPublication[],
    adapter: PublicationAdapter<T>
  ): Promise<void> {
    const { access } = this.context;
    try {
      this.assertActive();
      if (
        new Set(entries.map((entry) => entry.approval.itemId)).size !==
        entries.length
      )
        throw new ConfigSyncError(
          'Publication checkpoint owners must be distinct',
          ConfigSyncFailureReason.InvalidInput
        );
      await waitForCloudOperation(
        access.guard.beforeCommit(),
        access.guard.signal
      );
      this.assertActive();
      const discovered = await this.context.sources();
      const prepared: {
        entry: ConfigPreparedPublication;
        assertCurrent: () => void;
      }[] = [];
      for (const entry of entries) {
        try {
          const current = await this.context.observe(
            entry.approval,
            discovered
          );
          this.assertActive();
          this.assertApproved(entry, current);
          if (current.kind === 'source') {
            const identity = new ConfigSyncIdentity();
            const existing = await waitForCloudOperation(
              identity.read(current.location, current.item.category),
              access.guard.signal
            );
            if (existing && existing.itemId !== current.item.itemId)
              throw new ConfigSyncError(
                'Configuration identity changed after preview',
                ConfigSyncFailureReason.LocalChanged
              );
            if (!existing)
              await this.ownWrite(() =>
                identity.relink({
                  location: current.location,
                  identity: current.item,
                  expected: undefined,
                  guard: {
                    ...access.guard,
                    beforeCommit: async () => access.guard.assertCanCommit(),
                  },
                })
              );
          }
          prepared.push({
            entry,
            assertCurrent: this.finalCheck(current, discovered),
          });
        } catch (error) {
          logWarn('Configuration changed while preparing publication', {
            reason: getConfigSyncFailure(error).reason,
            phase: 'publish',
          });
          access.guard.assertCanCommit();
          adapter.reject(entry, error);
        }
      }
      // No await between this sweep and the transport call: later preparation cannot stale earlier bytes.
      const ready: ConfigPreparedPublication[] = [];
      for (const preparedEntry of prepared) {
        try {
          preparedEntry.assertCurrent();
          ready.push(preparedEntry.entry);
        } catch (error) {
          logWarn('Configuration changed before publication', {
            reason: getConfigSyncFailure(error).reason,
            phase: 'publish',
          });
          access.guard.assertCanCommit();
          adapter.reject(preparedEntry.entry, error);
        }
      }
      if (!ready.length) return;
      const confirmed = await this.ownWrite(async () => {
        const responses = await adapter.write(ready);
        return responses.flatMap((response) => {
          adapter.record(response.outcome);
          if (!response.remote) return [];
          const recover = () => adapter.recover(response.outcome);
          this.pendingRecovery.add(recover);
          return [{ ...response, remote: response.remote, recover }];
        });
      });
      // Record every server outcome before any asynchronous local work can fail or expire.
      if (!confirmed.length) return;
      this.assertActive();
      await waitForCloudOperation(
        access.guard.beforeCommit(),
        access.guard.signal
      );
      this.assertActive();
      const installed = await this.context.sources();
      const parallel: typeof confirmed = [];
      const serial: typeof confirmed = [];
      for (const response of confirmed) {
        // Only established independent file kinds overlap; future kinds stay serial.
        switch (response.entry.local.item.category) {
          case ConfigItemCategory.Skill:
          case ConfigItemCategory.Droid:
          case ConfigItemCategory.Command:
          case ConfigItemCategory.Instructions:
            parallel.push(response);
            break;
          default:
            serial.push(response);
        }
      }
      const pending = parallel.values();
      await Promise.all(
        Array.from({ length: Math.min(4, parallel.length) }, async () => {
          while (!this.stopped && !access.guard.signal.aborted) {
            const response = pending.next();
            if (response.done) return;
            await this.acknowledge(response.value, installed, adapter);
          }
        })
      );
      // Plugin/hook proofs witness mutable settings epochs. Finish the pool first.
      for (const response of serial) {
        if (this.stopped || access.guard.signal.aborted) break;
        await this.acknowledge(response, installed, adapter);
      }
      this.recover();
    } catch (error) {
      this.recover();
      throw error;
    }
  }

  private async acknowledge<T>(
    response: ConfigPublicationResponse<T> & {
      remote: ConfigMergeBase;
      recover: () => void;
    },
    installed: ConfigDiscoveredSource[],
    adapter: PublicationAdapter<T>
  ): Promise<void> {
    let entered = false;
    try {
      this.assertActive();
      const current = await this.context.observe(
        response.entry.approval,
        installed
      );
      this.assertActive();
      if (current.item.itemId !== response.entry.approval.itemId)
        throw new ConfigSyncError(
          'Configuration identity changed after publication',
          ConfigSyncFailureReason.LocalChanged
        );
      if (!equalConfigStates(current.state, response.remote.state)) {
        response.recover();
        return;
      }
      const baseGuard = this.context.checkpointGuard(current);
      let assertCurrent = this.finalCheck(current, installed);
      await this.ownWrite(async () => {
        entered = true;
        try {
          const recorded = await this.context.workspace.acknowledgeObservation(
            current,
            response.remote,
            {
              signal: this.context.access.guard.signal,
              beforeCommit: async () => {
                await waitForCloudOperation(
                  baseGuard.beforeCommit(),
                  this.context.access.guard.signal
                );
                this.assertActive();
                const fresh = await this.context.sources();
                const observation = await this.context.observe(
                  response.entry.approval,
                  fresh
                );
                this.assertActive();
                if (
                  observation.item.itemId !== response.entry.approval.itemId ||
                  !equalConfigStates(observation.state, response.remote.state)
                )
                  throw new ConfigSyncError(
                    'Configuration changed before checkpoint acknowledgement',
                    ConfigSyncFailureReason.LocalChanged
                  );
                assertCurrent = this.finalCheck(observation, fresh);
                assertCurrent();
              },
              assertCanCommit: () => {
                this.assertActive();
                baseGuard.assertCanCommit();
                assertCurrent();
              },
            }
          );
          if (recorded) adapter.acknowledged?.(response.outcome);
          else response.recover();
        } catch (error) {
          // Recovery and cleanup belong to the entered mutation, not its caller.
          response.recover();
          throw error;
        } finally {
          this.pendingRecovery.delete(response.recover);
        }
      });
    } catch (error) {
      // Late pure observations cannot revise already sealed terminal outcomes.
      if (this.stopped && !entered) return;
      logWarn('Published configuration could not be acknowledged locally', {
        reason: getConfigSyncFailure(error).reason,
        phase: 'publish',
      });
      if (!entered) response.recover();
    } finally {
      this.pendingRecovery.delete(response.recover);
    }
  }

  /** The operation deadline can stop awaiting commit while confirmed local work is still pending. */
  recover(): void {
    for (const recover of this.pendingRecovery) recover();
    this.pendingRecovery.clear();
  }
}
