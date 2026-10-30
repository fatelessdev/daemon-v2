import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';

import { getConfigSyncFailure } from './utils';
import { FactorySettingsFolder } from '../FactorySettingsFolder';
import { PluginMarketplaceManager } from '../PluginMarketplaceManager';

import type { ConfigSyncWorkspace } from './ConfigSyncWorkspace';
import type {
  ConfigAccess,
  ConfigInstallationAdmission,
  ConfigInstallationPreparation,
  ConfigInstallOutcome,
  ConfigItemManagerOptions,
  ConfigSyncFailure,
} from './types';

/** Installs files, activates settings, then acknowledges under a fresh post-write admission. */
export class ConfigItemInstaller {
  private readonly options: ConfigItemManagerOptions;

  private readonly admit: ConfigInstallationAdmission;

  private deferRefresh = false;

  private refreshPending = false;

  constructor(
    options: ConfigItemManagerOptions,
    admit: ConfigInstallationAdmission
  ) {
    this.options = options;
    this.admit = admit;
  }

  /** Drain a bounded cohort before refreshing the settings shared by its operations. */
  async batch<T>(actions: readonly (() => Promise<T>)[]): Promise<{
    outcomes: PromiseSettledResult<T>[];
    refreshFailure?: ConfigSyncFailure;
  }> {
    this.deferRefresh = true;
    let outcomes: PromiseSettledResult<T>[];
    try {
      outcomes = await Promise.allSettled(
        actions.map(async (action) => await action())
      );
    } finally {
      this.deferRefresh = false;
    }
    try {
      this.flushRefresh();
    } catch (error) {
      const refreshFailure = getConfigSyncFailure(error);
      logWarn('Configuration cohort settings refresh did not complete', {
        reason: refreshFailure.reason,
      });
      return { outcomes, refreshFailure };
    }
    return { outcomes };
  }

  private flushRefresh(): void {
    if (this.deferRefresh || !this.refreshPending) return;
    this.refreshPending = false;
    this.options.settingsManager.refresh({ scope: 'local' });
  }

  async apply<T>(
    prepare: (
      access: ConfigAccess,
      workspace: ConfigSyncWorkspace
    ) => Promise<ConfigInstallationPreparation<T>>
  ): Promise<ConfigInstallOutcome<T>> {
    let wroteFiles = false;
    const mutations: Promise<unknown>[] = [];
    try {
      const { prepared, activation } = await this.admit(
        async (access, workspace) => {
          const preparation = await prepare(access, workspace);
          if (preparation.kind === 'unchanged')
            return { prepared: preparation, activation: undefined };
          preparation.guard.assertCanCommit();
          wroteFiles = true;
          const installation = workspace.writeInstallation(
            preparation.plan,
            preparation.guard
          );
          mutations.push(installation);
          const installed = await installation;
          wroteFiles = installed.wroteFiles;
          return { prepared: preparation, activation: installed.activation };
        }
      );
      if (activation) {
        try {
          await this.admit((access, workspace) => {
            access.guard.assertCanCommit();
            const activationWork = (async () => {
              const beforeCommit = async () => {
                await access.guard.beforeCommit();
                await workspace.assertPendingActivation(activation);
              };
              const guard = { ...access.guard, beforeCommit };
              if (activation.pending.kind === 'plugin') {
                await new PluginMarketplaceManager(
                  this.options.settingsManager,
                  {
                    workingDirectory: this.options.cwd,
                  }
                ).applyConfigurationPlugin({
                  itemId: activation.item.itemId,
                  reference: activation.pending.reference,
                  scope: SettingsLevel.User,
                  guard,
                });
              } else {
                await new FactorySettingsFolder(
                  activation.pending.directory
                ).clearHookFallbacks(activation.pending.fallbacks, guard);
              }
            })();
            mutations.push(activationWork);
            return activationWork;
          });
          await this.admit((access, workspace) => {
            access.guard.assertCanCommit();
            const acknowledgement = workspace.completeActivation(
              activation,
              access.guard
            );
            mutations.push(acknowledgement);
            return acknowledgement;
          });
        } catch (error) {
          const failure = getConfigSyncFailure(error);
          logWarn('Configuration activation did not complete', {
            reason: failure.reason,
          });
          return {
            kind: 'files-only',
            result: prepared.result,
            failure,
          };
        }
      }
      return { kind: 'installed', result: prepared.result };
    } finally {
      // Drain owned writes, not read-only preparation that cannot commit after expiry.
      await Promise.allSettled(mutations);
      this.refreshPending ||= wroteFiles;
      this.flushRefresh();
    }
  }
}
