import { logInfo, MetaError } from '@factory/logging';
import {
  Updater,
  RemoteConfig,
  UpdaterState,
  UpdaterStateType,
} from '@factory/updater';

import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import {
  hasTerminalProcessHandoffOwner,
  prepareTerminalForProcessHandoff,
} from '@/utils/interactiveTerminalState';
import { endProgramResume } from '@/utils/programResume';
import { startsRefused } from '@/utils/shutdownCoordinator';
import { TerminalSpinner, createSpinner } from '@/utils/terminalSpinner';

/**
 * Build the remote config for the CLI updater based on the current environment.
 * Customer Prem always uses its local update API, which only computers Prem
 * provisioned reach (see getAdministratorDistributedOrigin). Hosted
 * production uses the public CDN; hosted development uses the backend API.
 */
export function getCliRemoteConfig(): RemoteConfig {
  const environment = getEnv();
  const auth = getRuntimeAuthConfig();
  if (auth.deployment?.kind === 'customer-prem') {
    return { apiUrl: auth.apiBaseUrl };
  }
  return environment.isProductionTier
    ? {
        baseUrl: `https://${environment.downloadsBucket}/${environment.downloadsPathPrefix}factory-cli/`,
      }
    : {
        apiUrl: environment.apiBaseUrl,
      };
}

/**
 * Factory's hosted installer command. Customer Prem has none: its operator
 * controls which Droid release the deployment approves.
 */
export function getManualUpdateCommand(): string | undefined {
  if (getRuntimeAuthConfig().deployment?.kind === 'customer-prem') {
    return undefined;
  }
  return process.platform === 'win32'
    ? 'irm https://app.factory.ai/cli/windows | iex'
    : 'curl -fsSL https://app.factory.ai/cli | sh';
}

let updateServiceInstance: Updater | null = null;

/**
 * Surrenders the terminal to a child running this binary again: the one way
 * this process is replaced on its terminal. Nothing is launched once starts
 * are refused, and the terminal is given up only while they are not; when
 * they become refused during the handoff, the terminal stays parked.
 */
export async function relaunchAsChild(
  reason: 'update' | 'deployment',
  args: readonly string[]
): Promise<void> {
  if (!startsRefused()) {
    await prepareTerminalForProcessHandoff(reason);
    if (!startsRefused()) {
      // The child takes over the terminal without the token, so this
      // process's record would resume a session the child may have left.
      endProgramResume();
      await Updater.launchUpdatedAsChild(args);
      return;
    }
  }
  logInfo('Skipped restart: this process is going away', { reason });
}

/**
 * Sink for every blocking-update state. UpdateService registers its state
 * channel at its update entry points: the footer renders it while an
 * interactive surface owns the terminal, and the exit drain reads it in every
 * mode to tell an abortable check from a swap under way.
 */
let updaterStateForwarder: ((state: UpdaterState) => void) | null = null;

/** Register the sink for every blocking-update state. */
export function setUpdaterStateForwarder(
  forwarder: (state: UpdaterState) => void
): void {
  updaterStateForwarder = forwarder;
}

/**
 * Get or create the singleton UpdateService instance.
 *
 * This wrapper configures the updater with:
 * - Environment-based remote config (prod CDN vs dev S3 vs preprod)
 * - Terminal spinner UI integration via state callbacks
 */

export function getUpdateService(): Updater {
  if (!updateServiceInstance) {
    let spinner: TerminalSpinner | null = null;
    const environment = getEnv();

    updateServiceInstance = new Updater({
      currentVersion: process.env.CLI_VERSION || '',
      remoteConfig: getCliRemoteConfig(),
      deploymentEnv: environment.deploymentEnv,
      onStateChange: (state: UpdaterState) => {
        updaterStateForwarder?.(state);
        // The raw spinner would paint over Ink frames.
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

          case UpdaterStateType.UpdateAvailable: {
            const message = t('common:updateSpinner.updatingToVersion', {
              version: state.version,
            });
            // A blocking install checks before it reaches the updater, so its
            // progress starts here rather than at Checking.
            if (spinner) {
              spinner.updateMessage(message);
            } else {
              spinner = createSpinner({ message });
              spinner.start();
            }
            break;
          }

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
              const manualUpdateCommand = getManualUpdateCommand();
              spinner.stopWithError(
                manualUpdateCommand === undefined
                  ? t('common:updateSpinner.autoUpdateFailedCustomerPrem')
                  : t('common:updateSpinner.autoUpdateFailed', {
                      command: manualUpdateCommand,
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
