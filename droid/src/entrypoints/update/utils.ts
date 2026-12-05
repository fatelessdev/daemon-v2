import { clearLine, cursorTo } from 'readline';

import chalk from 'chalk';

import { logWarn } from '@factory/logging';
import { UpdaterStateType } from '@factory/updater';

import { getI18n } from '@/i18n';
import { truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { drainWrites, trackWrites } from '@/utils/stdioDrain';

import type { UpdaterConfig, UpdaterState } from '@factory/updater';
import type { Writable } from 'node:stream';

type ProgressOutput = Writable & { isTTY?: boolean; columns?: number };

/** Megabytes to one decimal, or to two significant digits below 1 MB, so a small download never reads as 0. */
function toMegabytes(bytes: number): number {
  return bytes >= 1_000_000
    ? Math.round(bytes / 100_000) / 10
    : Number((bytes / 1_000_000).toPrecision(2));
}

function createDownloadProgress(
  stdout: ProgressOutput,
  beginOutput: () => void
) {
  const isTTY = !!stdout.isTTY;
  let latestProgress:
    | Parameters<NonNullable<UpdaterConfig['onDownloadProgress']>>[0]
    | undefined;
  let lastPrintedBytes = -1;
  let lastPrintedAt = -Infinity;
  let progressLineActive = false;

  function renderProgress(): void {
    if (!latestProgress) return;
    const { downloadedBytes, totalBytes } = latestProgress;
    const downloadedMB = toMegabytes(downloadedBytes);
    const t = getI18n().t;
    const details = totalBytes
      ? t('commands:update.downloadProgress', {
          downloadedMB,
          totalMB: toMegabytes(totalBytes),
          percentage: Math.min(
            100,
            Math.floor((downloadedBytes / totalBytes) * 100)
          ),
        })
      : t('commands:update.downloadProgressUnknownTotal', { downloadedMB });
    const text = `  ${details}`;
    // Reserve room for deferred wrap and terminals that render the ellipsis wide.
    const line = chalk.gray(
      isTTY
        ? truncateEndByDisplayWidth(
            text,
            Math.max(0, (stdout.columns ?? 80) - 2)
          )
        : text
    );
    beginOutput();
    if (isTTY) {
      cursorTo(stdout, 0);
      clearLine(stdout, 0);
      stdout.write(line);
      progressLineActive = true;
    } else {
      stdout.write(`${line}\n`);
    }
    lastPrintedBytes = downloadedBytes;
    lastPrintedAt = Date.now();
  }

  const onDownloadProgress: NonNullable<UpdaterConfig['onDownloadProgress']> = (
    progress
  ) => {
    latestProgress = progress;
    if (isTTY || Date.now() - lastPrintedAt >= 10_000) {
      renderProgress();
    }
  };

  function finish(): void {
    if (latestProgress && latestProgress.downloadedBytes !== lastPrintedBytes) {
      renderProgress();
    }
    if (progressLineActive) {
      stdout.write('\n');
      progressLineActive = false;
    }
    latestProgress = undefined;
  }

  return { onDownloadProgress, finish };
}

function createStateChangeHandler(
  versionRef: Readonly<{ value: string }>,
  finishDownload: () => void,
  write: (message: string) => void
) {
  return (state: UpdaterState): void => {
    finishDownload();
    const t = getI18n().t;
    let message: string;
    switch (state.type) {
      case UpdaterStateType.Downloading:
        message = t(
          state.fallback
            ? 'commands:update.downloadingFallback'
            : 'commands:update.downloading',
          { version: versionRef.value }
        );
        break;
      case UpdaterStateType.Verifying:
        message = t('commands:update.verifying');
        break;
      case UpdaterStateType.Installing:
        message = t('commands:update.installing');
        break;
      case UpdaterStateType.Error:
        process.stderr.write(
          `${chalk.red(t('commands:update.updateError', { message: state.error.message }))}\n`
        );
        return;
      default:
        return;
    }
    write(`${chalk.gray(message)}\n`);
  };
}

/** Best-effort manual-update output; a failed render disables further progress. */
export function createUpdateProgressHandlers(
  versionRef: Readonly<{ value: string }>,
  stdout: ProgressOutput = process.stdout
) {
  let enabled = true;
  let listening = false;

  function disableOutput(error: unknown): void {
    if (!enabled) return;
    enabled = false;
    logWarn('Update progress output failed; continuing without progress', {
      cause: error,
    });
  }

  function beginOutput(): void {
    if (listening) return;
    trackWrites(stdout);
    stdout.on('error', disableOutput);
    listening = true;
  }

  const download = createDownloadProgress(stdout, beginOutput);
  const onStateChange = createStateChangeHandler(
    versionRef,
    download.finish,
    (message) => {
      beginOutput();
      stdout.write(message);
    }
  );

  function render(action: () => void): void {
    if (!enabled) return;
    try {
      action();
    } catch (error) {
      disableOutput(error);
    }
  }

  const onDownloadProgress: NonNullable<UpdaterConfig['onDownloadProgress']> = (
    progress
  ) => {
    render(() => download.onDownloadProgress(progress));
  };

  return {
    onDownloadProgress,
    onStateChange: (state: UpdaterState) => render(() => onStateChange(state)),
    finish: async (): Promise<void> => {
      render(download.finish);
      if (!listening) return;
      try {
        await drainWrites(stdout);
        // Write callbacks may precede their stream error event by a next tick.
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      } finally {
        enabled = false;
        stdout.off('error', disableOutput);
        listening = false;
      }
    },
  };
}
