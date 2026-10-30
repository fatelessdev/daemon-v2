import chalk from 'chalk';
import { SemVer, valid as semverValid } from 'semver';

import { logException, logInfo } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { Updater, UpdateOutcome } from '@factory/updater';

import { createUpdateProgressHandlers } from '@/entrypoints/update/utils';
import {
  getEnv,
  getRuntimeAuthConfig,
  suppressAutomaticSettingsWrites,
} from '@/environment';
import { getI18n } from '@/i18n';
import { settingsService } from '@/services/SettingsService';
import { getCliRemoteConfig } from '@/services/update/getUpdateService';
import {
  reportUpdateInstallLatency,
  reportUpdateLatency,
} from '@/services/update/UpdateService';
import { waitForFactoryTelemetryConsent } from '@/telemetry/consent';
import {
  beginStartupMetricPhase,
  initializeStartupTelemetry,
  markStartupFailed,
  markStartupReady,
  runBlockingStartupPhase,
} from '@/utils/startupLatency';

import type { UpdateInfo } from '@factory/updater';

const UPDATE_SOURCE = 'manual';

interface UpdateCommandOptions {
  check?: boolean;
  version?: string;
}

function writeStdout(message: string): void {
  process.stdout.write(`${message}\n`);
}

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

function printManualUpdateInstructions(): void {
  const t = getI18n().t;
  const manualUpdateCommand =
    process.platform === 'win32'
      ? 'irm https://app.factory.ai/cli/windows | iex'
      : 'curl -fsSL https://app.factory.ai/cli | sh';

  writeStdout(chalk.gray(t('commands:update.manualUpdateHint')));
  writeStdout(chalk.cyan(`  ${manualUpdateCommand}`));
}

function resolvePlatform(): 'darwin' | 'linux' | 'windows' {
  switch (process.platform) {
    case 'darwin':
    case 'linux':
      return process.platform;
    case 'win32':
      return 'windows';
    default:
      return process.platform as 'linux';
  }
}

function resolveArch(): 'x64' | 'arm64' | 'x64-baseline' {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (arch === 'x64' && process.env.IS_BASELINE === 'true') {
    return 'x64-baseline';
  }
  return arch;
}

function buildUpdateInfoForVersion(
  targetVersion: string,
  currentVersion: string
): UpdateInfo {
  const targetSemVer = new SemVer(targetVersion);
  const currentSemVer = new SemVer(currentVersion);
  const platform = resolvePlatform();
  const arch = resolveArch();
  const binaryName = process.platform === 'win32' ? 'droid.exe' : 'droid';
  const releasePath = `releases/${targetSemVer.toString()}/${platform}/${arch}`;

  return {
    version: targetSemVer,
    binPath: `${releasePath}/${binaryName}`,
    checksumPath: `${releasePath}/${binaryName}.sha256`,
    isRollback: targetSemVer.compare(currentSemVer) < 0,
  };
}

/** Resolves to the outcome of the update it attempted, if it attempted one. */
async function runUpdate(
  options: UpdateCommandOptions
): Promise<UpdateOutcome | undefined> {
  const t = getI18n().t;
  const environment = getEnv();
  const { extras } = environment;

  if (!extras.autoUpdateEnabled) {
    writeStdout(chalk.yellow(t('commands:update.autoUpdateNotAvailable')));
    writeStdout(chalk.gray(t('commands:update.runNpmUpdate')));
    return;
  }

  if (getRuntimeAuthConfig().airgapEnabled) {
    writeStdout(
      chalk.yellow('Auto-update is disabled because Airgap Mode is enabled.')
    );
    return;
  }

  const currentVersion = process.env.CLI_VERSION;

  if (!currentVersion || !semverValid(currentVersion)) {
    writeStderr(chalk.yellow(t('commands:update.cannotDetermineVersion')));
    return;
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

  const updater = new Updater({
    currentVersion,
    binaryName: process.platform === 'win32' ? 'droid.exe' : 'droid',
    remoteConfig: getCliRemoteConfig(),
    deploymentEnv: environment.deploymentEnv,
    onStateChange: progress.onStateChange,
    onDownloadProgress: progress.onDownloadProgress,
  });

  // An empty --version (e.g. an unset shell variable) must fail validation
  // rather than fall through to updating to the latest release.
  const isTargetedUpdate = options.version !== undefined;
  let updateInfo: UpdateInfo | null;

  if (options.version !== undefined) {
    if (!semverValid(options.version)) {
      writeStderr(
        chalk.red(
          t('commands:update.invalidVersionFormat', {
            version: options.version,
          })
        )
      );
      writeStdout(chalk.gray(t('commands:update.validSemverHint')));
      process.exitCode = 1;
      return;
    }
    updateInfo = buildUpdateInfoForVersion(options.version, currentVersion);
  } else {
    writeStdout(chalk.gray(t('commands:update.checkingForUpdates')));
    updateInfo = await runBlockingStartupPhase(StartupPhase.UpdateCheck, () =>
      updater.checkForUpdates()
    );
  }

  if (!updateInfo) {
    writeStdout(chalk.green(t('commands:update.alreadyUpToDate')));
    return UpdateOutcome.NoUpdate;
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
    return;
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

  const installPhase = beginStartupMetricPhase(
    Metric.CLI_STARTUP_UPDATE_INSTALL_LATENCY
  );
  try {
    const outcome = await installPhase
      .runInContext(() =>
        updater.performUpdate(updateInfo, { launchUpdatedAsChild: false })
      )
      .finally(progress.finish);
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
    } else if (outcome === UpdateOutcome.PendingRestart) {
      writeStdout(
        chalk.green(
          t('commands:update.updateStaged', { version: targetVersion })
        )
      );
      writeStdout(chalk.gray(t('commands:update.appliedOnNextLaunch')));
    } else if (outcome === UpdateOutcome.Skipped) {
      writeStdout(
        chalk.yellow(
          t('commands:update.updateSkipped', { version: targetVersion })
        )
      );
    } else if (outcome === UpdateOutcome.Error) {
      writeStderr(chalk.red(t('commands:update.updateFailed')));
      writeStdout('');
      printManualUpdateInstructions();
      process.exitCode = 1;
    }
    return outcome;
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
    return UpdateOutcome.Error;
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
  let outcome: UpdateOutcome | undefined;
  try {
    outcome = await updatePhase.runInContext(() => runUpdate(options));
  } catch (error) {
    reportUpdateLatency(updatePhase, UpdateOutcome.Error, UPDATE_SOURCE);
    markStartupFailed(error);
    throw error;
  }
  if (outcome === undefined) {
    updatePhase.endWithoutMetric();
  } else {
    reportUpdateLatency(updatePhase, outcome, UPDATE_SOURCE);
  }
  markStartupReady();
  if (outcome !== undefined && outcome !== UpdateOutcome.NoUpdate) {
    await waitForFactoryTelemetryConsent();
  }
}
