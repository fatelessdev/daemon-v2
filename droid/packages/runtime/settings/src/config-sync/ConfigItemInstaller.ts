import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';

import { FactorySettingsFolder } from '../FactorySettingsFolder';
import { PluginMarketplaceManager } from '../PluginMarketplaceManager';
import { getConfigSyncFailure } from './utils';

import type { ConfigSyncWorkspace } from './ConfigSyncWorkspace';
import type {
  ConfigAccess,
  ConfigInstallationAdmission,
  ConfigInstallationPreparation,
  ConfigInstallOutcome,
  ConfigItemManagerOptions,
} from './types';

/** Installs files, activates settings, then acknowledges under a fresh post-write admission. */
export class ConfigItemInstaller {
  private readonly options: ConfigItemManagerOptions;

  private readonly admit: ConfigInstallationAdmission;

  constructor(
    options: ConfigItemManagerOptions,
    admit: ConfigInstallationAdmission,
    private readonly refreshSettings: (itemId: string) => void = () =>
      options.settingsManager.refresh({ scope: 'local' })
  ) {
    this.options = options;
    this.admit = admit;
  }

  async apply<T>(
    prepare: (
      access: ConfigAccess,
      workspace: ConfigSyncWorkspace
    ) => Promise<ConfigInstallationPreparation<T>>
  ): Promise<ConfigInstallOutcome<T>> {
    let wroteFiles = false;
    let writtenItemId: string | undefined;
    const mutations: Promise<unknown>[] = [];
    try {
      const { prepared, activation } = await this.admit(
        async (access, workspace) => {
          const preparation = await prepare(access, workspace);
          if (preparation.kind === 'unchanged')
            return { prepared: preparation, activation: undefined };
          preparation.guard.assertCanCommit();
          writtenItemId = preparation.plan.itemId;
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
          await this.admit(
            (access, workspace) => {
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
            },
            {
              // Enabled plugins may acquire immutable artifacts before activation.
              timeoutMs:
                activation.pending.kind === 'plugin' &&
                activation.pending.reference.enabled
                  ? 120_000
                  : undefined,
            }
          );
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
      if (wroteFiles && writtenItemId) this.refreshSettings(writtenItemId);
    }
  }
}
