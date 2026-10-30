import { MetaError } from '@factory/logging';
import {
  Updater,
  RemoteConfig,
  UpdaterState,
  UpdaterStateType,
} from '@factory/updater';

import { getEnv } from '@/environment';
import { getI18n } from '@/i18n';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  hasTerminalProcessHandoffOwner,
  prepareTerminalForProcessHandoff,
} from '@/utils/interactiveTerminalState';
import { getLaunchArgv } from '@/utils/startupProcess';
import { TerminalSpinner, createSpinner } from '@/utils/terminalSpinner';

/**
 * Build the remote config for the CLI updater based on the current environment.
 * Production tiers use the public CDN; development uses the backend API.
 */
export function getCliRemoteConfig(): RemoteConfig {
  const environment = getEnv();
  return environment.isProductionTier
    ? {
        baseUrl: `https://${environment.downloadsBucket}/${environment.downloadsPathPrefix}factory-cli/`,
      }
    : {
        apiUrl: environment.apiBaseUrl,
      };
}

let updateServiceInstance: Updater | null = null;

/**
 * Sink for blocking-update progress. UpdateService registers its state
 * emitter at its update entry points and receives every state in every mode:
 * the exit drain reads the install phase from it, and a headless daemon
 * installs too. Terminal ownership only decides whether the raw spinner also
 * paints (it must not paint over Ink frames).
 */
let updaterStateForwarder: ((state: UpdaterState) => void) | null = null;

/**
 * Register the sink for updater states.
 */
export function setUpdaterStateForwarder(
  forwarder: (state: UpdaterState) => void
): void {
  updaterStateForwarder = forwarder;
}

/**
 * Get or create the singleton UpdateService instance.
 *
 * This wrapper configures the updater with:
 * - CLI-specific binary name (droid/droid.exe)
 * - Environment-based remote config (prod CDN vs dev S3 vs preprod)
 * - Terminal spinner UI integration via state callbacks
 */

export function getUpdateService(): Updater {
  if (!updateServiceInstance) {
    let spinner: TerminalSpinner | null = null;
    const environment = getEnv();

    updateServiceInstance = new Updater({
      currentVersion: process.env.CLI_VERSION || '',
      binaryName: process.platform === 'win32' ? 'droid.exe' : 'droid',
      remoteConfig: getCliRemoteConfig(),
      deploymentEnv: environment.deploymentEnv,
      relaunchArgs: getLaunchArgv().slice(2),
      onBeforeRestart: async () => {
        await CliTelemetryClient.getInstance().forceFlush();
        await prepareTerminalForProcessHandoff();
      },
      onStateChange: (state: UpdaterState) => {
        updaterStateForwarder?.(state);
        if (hasTerminalProcessHandoffOwner()) {
          if (spinner) {
            spinner.stop();
            spinner = null;
          }
          return;
        }

        const t = getI18n().t;
        switch (state.type) {
          case UpdaterStateType.Checking:
            if (!spinner) {
              spinner = createSpinner({
                message: t('common:updateSpinner.checking'),
              });
              spinner.start();
            }
            break;

          case UpdaterStateType.NoUpdate:
            if (spinner) {
              spinner.stopWithMessage(
                t('common:updateSpinner.alreadyUpToDate')
              );
            }
            break;

          case UpdaterStateType.UpdateAvailable:
            if (spinner) {
              spinner.updateMessage(
                t('common:updateSpinner.updatingToVersion', {
                  version: state.version,
                })
              );
            }
            break;

          case UpdaterStateType.Downloading:
            if (spinner) {
              spinner.updateMessage(t('common:updateSpinner.downloading'));
            }
            break;

          case UpdaterStateType.Verifying:
            if (spinner) {
              spinner.updateMessage(t('common:updateSpinner.verifying'));
            }
            break;

          case UpdaterStateType.Installing:
            if (spinner) {
              spinner.updateMessage(t('common:updateSpinner.installing'));
            }
            break;

          case UpdaterStateType.Complete:
            if (spinner) {
              const message = state.skipped
                ? t('common:updateSpinner.skippedUpdate', {
                    version: state.version,
                  })
                : t('common:updateSpinner.successfullyUpdated', {
                    version: state.version,
                  });
              spinner.stopWithMessage(message);
            }
            break;

          case UpdaterStateType.Error:
            if (spinner) {
              const manualUpdateCommand =
                process.platform === 'win32'
                  ? 'irm https://app.factory.ai/cli/windows | iex'
                  : 'curl -fsSL https://app.factory.ai/cli | sh';
              spinner.stopWithError(
                t('common:updateSpinner.autoUpdateFailed', {
                  command: manualUpdateCommand,
                })
              );
            }
            break;

          case UpdaterStateType.PendingInstall:
            // Windows only: update staged, will apply on next restart
            if (spinner) {
              spinner.stopWithMessage(
                t('common:updateSpinner.pendingInstall', {
                  version: state.version,
                })
              );
            }
            break;
          default:
            throw new MetaError('Unknown updater state type:', {
              type: (state as UpdaterState).type,
            });
        }
      },
    });
  }

  return updateServiceInstance;
}
