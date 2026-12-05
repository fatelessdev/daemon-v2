import chalk from 'chalk';
import { valid as semverValid } from 'semver';

import { logException, logInfo } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { StartupPhase } from '@factory/logging/tracing/startup';
import {
  Updater,
  UpdateOutcome,
  UpdateSkipReason,
  UpdaterStateType,
} from '@factory/updater';

import { createUpdateProgressHandlers } from '@/entrypoints/update/utils';
import {
  getEnv,
  getRuntimeAuthConfig,
  suppressAutomaticSettingsWrites,
} from '@/environment';
import { getI18n } from '@/i18n';
import { settingsService } from '@/services/SettingsService';
import {
  getCliRemoteConfig,
  getManualUpdateCommand,
} from '@/services/update/getUpdateService';
import { getAdministratorDistributedOrigin } from '@/services/update/status';
import {
  UNPUBLISHED_PREM_RELEASE,
  beginUpdateInstallPhase,
  classifyUnpublishedPremRelease,
  premReleaseCheckOutcome,
  reportUpdateInstallLatency,
  reportUpdateLatency,
} from '@/services/update/UpdateService';
import { waitForFactoryTelemetryConsent } from '@/telemetry/consent';
import { ShutdownSignal } from '@/utils/enums';
import {
  beginStartupMetricPhase,
  initializeStartupTelemetry,
  markStartupFailed,
  markStartupReady,
  runBlockingStartupPhase,
} from '@/utils/startupLatency';

import type { UpdateInfo } from '@factory/updater';

const UPDATE_SOURCE = 'manual';

/**
 * Interrupts the swap must outlive: on Windows it moves the running binary
 * aside before linking the new one into its name, so dying in between
 * leaves no binary to launch, and it retries a locked binary for up to
 * `DAEMON_UPDATE_FILE_LOCK_RETRY_MS` before moving it.
 */
const SWAP_INTERRUPTS = [
  ShutdownSignal.SIGINT,
  ShutdownSignal.SIGTERM,
  ShutdownSignal.SIGHUP,
  ShutdownSignal.SIGBREAK,
] as const;

function ignoreInterrupt(): void {}

interface UpdateCommandOptions {
  check?: boolean;
  version?: string;
}

/** What one `droid update` run did. */
interface UpdateRunResult {
  /** Absent when the run reports no update metric. */
  outcome?: UpdateOutcome;
  installAttempted: boolean;
}

function withoutInstall(outcome?: UpdateOutcome): UpdateRunResult {
  return { outcome, installAttempted: false };
}

function writeStdout(message: string): void {
  process.stdout.write(`${message}\n`);
}

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

function printManualUpdateInstructions(): void {
  const t = getI18n().t;
  const manualUpdateCommand = getManualUpdateCommand();
  if (manualUpdateCommand === undefined) {
    writeStdout(chalk.gray(t('commands:update.customerPremUpdateHint')));
    return;
  }

  writeStdout(chalk.gray(t('commands:update.manualUpdateHint')));
  writeStdout(chalk.cyan(`  ${manualUpdateCommand}`));
}

async function runUpdate(
  options: UpdateCommandOptions
): Promise<UpdateRunResult> {
  const t = getI18n().t;
  const environment = getEnv();
  const { extras } = environment;

  if (!extras.autoUpdateEnabled) {
    writeStdout(chalk.yellow(t('commands:update.autoUpdateNotAvailable')));
    writeStdout(chalk.gray(t('commands:update.runNpmUpdate')));
    return withoutInstall();
  }

  if (getRuntimeAuthConfig().airgapEnabled) {
    writeStdout(
      chalk.yellow('Auto-update is disabled because Airgap Mode is enabled.')
    );
    return withoutInstall();
  }

  if (getAdministratorDistributedOrigin() !== undefined) {
    writeStdout(chalk.yellow(t('commands:update.administratorDistributed')));
    writeStdout(chalk.gray(t('commands:update.customerPremUpdateHint')));
    return withoutInstall();
  }

  const currentVersion = process.env.CLI_VERSION;

  if (!currentVersion || !semverValid(currentVersion)) {
    writeStderr(chalk.yellow(t('commands:update.cannotDetermineVersion')));
    return withoutInstall();
  }

  writeStdout(chalk.bold(t('commands:update.title')));
  writeStdout(
    t('commands:update.currentVersion', {
      version: chalk.cyan(currentVersion),
    })
  );
  writeStdout('');

  const targetVersionRef = { value: '' };
  const progress = createUpdateProgressHandlers(targetVersionRef);
  let skipReason: UpdateSkipReason | undefined;

  const updater = new Updater({
    currentVersion,
    remoteConfig: getCliRemoteConfig(),
    deploymentEnv: environment.deploymentEnv,
    onStateChange: (state) => {
      if (state.type === UpdaterStateType.Installing) {
        for (const signal of SWAP_INTERRUPTS) {
          process.on(signal, ignoreInterrupt);
        }
      }
      if (state.type === UpdaterStateType.Complete && state.skipped) {
        skipReason = state.reason;
      }
      progress.onStateChange(state);
    },
    onDownloadProgress: progress.onDownloadProgress,
  });

  // An empty --version (e.g. an unset shell variable) must fail validation
  // rather than fall through to updating to the latest release. A valid one
  // is normalized (`v1.2.3` to `1.2.3`), the form release paths and the
  // download plan use.
  const requestedVersion = options.version;
  const targetedVersion =
    requestedVersion === undefined ? undefined : semverValid(requestedVersion);
  if (targetedVersion === null) {
    writeStderr(
      chalk.red(
        t('commands:update.invalidVersionFormat', {
          version: requestedVersion,
        })
      )
    );
    writeStdout(chalk.gray(t('commands:update.validSemverHint')));
    process.exitCode = 1;
    return withoutInstall();
  }
  const isTargetedUpdate = targetedVersion !== undefined;
  if (!isTargetedUpdate) {
    writeStdout(chalk.gray(t('commands:update.checkingForUpdates')));
  }
  const updateInfo = await runBlockingStartupPhase(
    StartupPhase.UpdateCheck,
    () =>
      classifyUnpublishedPremRelease<UpdateInfo | null>(() =>
        targetedVersion === undefined
          ? updater.checkForUpdates()
          : updater.resolveUpdate(targetedVersion)
      ),
    { outcome: premReleaseCheckOutcome }
  );
  if (updateInfo === UNPUBLISHED_PREM_RELEASE) {
    writeStdout(chalk.yellow(t('commands:update.noApprovedRelease')));
    writeStdout(chalk.gray(t('commands:update.customerPremUpdateHint')));
    return withoutInstall(UpdateOutcome.Skipped);
  }

  if (!updateInfo) {
    writeStdout(chalk.green(t('commands:update.alreadyUpToDate')));
    return withoutInstall(UpdateOutcome.NoUpdate);
  }

  const targetVersion = updateInfo.version.version;
  targetVersionRef.value = targetVersion;

  if (options.check) {
    writeStdout(
      `${chalk.yellow('!')} ${t('commands:update.updateAvailable', { version: chalk.cyan(targetVersion) })}`
    );
    if (updateInfo.isRollback) {
      writeStdout(chalk.yellow(t('commands:update.rollbackNote')));
    }
    writeStdout('');
    writeStdout(chalk.gray(t('commands:update.runWithoutCheck')));
    return withoutInstall();
  }

  if (isTargetedUpdate) {
    writeStdout(
      t('commands:update.updatingToVersion', {
        version: chalk.cyan(targetVersion),
      })
    );
  } else {
    writeStdout(
      t('commands:update.updatingFromTo', {
        from: chalk.cyan(currentVersion),
        to: chalk.cyan(targetVersion),
      })
    );
    if (updateInfo.isRollback) {
      writeStdout(chalk.yellow(t('commands:update.rollbackNote')));
    }
  }
  writeStdout('');

  logInfo('Starting manual update', { version: targetVersion });

  const installPhase = beginUpdateInstallPhase();
  try {
    const outcome = await installPhase
      .runInContext(() => updater.performUpdate(updateInfo))
      .finally(() => {
        for (const signal of SWAP_INTERRUPTS) {
          process.removeListener(signal, ignoreInterrupt);
        }
        return progress.finish();
      });
    reportUpdateInstallLatency(installPhase, outcome, UPDATE_SOURCE);

    writeStdout('');

    if (outcome === UpdateOutcome.Updated) {
      writeStdout(
        chalk.green(
          t('commands:update.successfullyUpdated', {
            version: targetVersion,
          })
        )
      );
    } else if (outcome === UpdateOutcome.Skipped) {
      writeStdout(
        chalk.yellow(
          skipReason === UpdateSkipReason.InProgress
            ? t('commands:update.updateInProgress')
            : t('commands:update.updateSkipped', { version: targetVersion })
        )
      );
    } else if (outcome === UpdateOutcome.Error) {
      writeStderr(chalk.red(t('commands:update.updateFailed')));
      writeStdout('');
      printManualUpdateInstructions();
      process.exitCode = 1;
    }
    return { outcome, installAttempted: true };
  } catch (error) {
    reportUpdateInstallLatency(
      installPhase,
      UpdateOutcome.Error,
      UPDATE_SOURCE
    );
    const errorMessage = error instanceof Error ? error.message : String(error);
    writeStderr(
      chalk.red(
        t('commands:update.updateFailedWithMessage', {
          message: errorMessage,
        })
      )
    );
    writeStdout('');
    printManualUpdateInstructions();
    process.exitCode = 1;
    return { outcome: UpdateOutcome.Error, installAttempted: true };
  }
}

export async function run(options: UpdateCommandOptions): Promise<void> {
  // An update command must not sync preferences, so the full settings
  // service started below only reads them. Never restored: the process ends
  // with the command.
  suppressAutomaticSettingsWrites();
  // As in exec and daemon, the org load that settings initialization starts
  // is what settles Factory telemetry consent for a signed-in run with no
  // cached org snapshot. It is never joined: initialization can resolve on
  // provisional org state before consent settles, so the exit waits on
  // consent itself, and only after an install.
  void settingsService.initialize().then(undefined, (error: unknown) => {
    logException(error, '[update] Settings initialization failed');
  });
  const { initCliTracing } = await import('@/telemetry/system/initCliTracing');
  await runBlockingStartupPhase(StartupPhase.TracingInit, () =>
    initCliTracing({})
  );
  initializeStartupTelemetry({ resume: false });
  const updatePhase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_LATENCY
  );
  let result: UpdateRunResult;
  try {
    result = await updatePhase.runInContext(() => runUpdate(options));
  } catch (error) {
    reportUpdateLatency(updatePhase, UpdateOutcome.Error, UPDATE_SOURCE);
    markStartupFailed(error);
    throw error;
  }
  if (result.outcome === undefined) {
    updatePhase.endWithoutMetric();
  } else {
    reportUpdateLatency(updatePhase, result.outcome, UPDATE_SOURCE);
  }
  markStartupReady();
  if (result.installAttempted) {
    await waitForFactoryTelemetryConsent();
  }
}
