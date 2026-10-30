import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { constants as fsConstants, promises as fs } from 'fs';
import * as path from 'path';

import { SemVer } from 'semver';

import {
  BinaryDownloadPlanSchema,
  UpdateArch,
  UpdatePlatform,
} from '@factory/common/updater';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  SpanAttribute,
  SpanName,
  StartupOperationOutcome,
  StartupPhase,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';
import {
  acquireFileLock,
  isProcessAlive,
  releaseFileLock,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';
import { isErrnoException } from '@factory/utils/errors';
import {
  isAbortError,
  nextRetryDelay,
  retry,
  type RetrySchedule,
} from '@factory/utils/function';

import {
  PreservedBinaryResult,
  UpdateOutcome,
  UpdaterStateType,
} from './enums';
import { getRestartChildEnvironment, isBaselineBuild } from './environment';
import { preserveCurrentBinary } from './preservedBinary';
import {
  MAX_PENDING_UPDATE_ATTEMPTS,
  MAX_PENDING_UPDATE_AGE_MS,
} from './utils/constants';
import {
  setExecutablePermissions,
  setSecureDirectoryPermissions,
} from './utils/filePermissions';
import {
  deletePendingUpdateMarker,
  readPendingUpdateMarker,
  verifyStagedBinaryExists,
  writePendingUpdateMarker,
} from './utils/pendingUpdate';
import { renameWithRetry } from './utils/windowsRetry';

import type { PendingUpdateMarker, UpdateInfo, UpdaterConfig } from './types';
import type { BinaryDownloadPlan } from '@factory/common/updater';
import type { StartupOperationScope } from '@factory/logging/tracing/startup';

interface UpdateLaunchOptions {
  launchUpdatedAsChild?: boolean;
  /**
   * Run the installed binary once after replacement. Immediate-relaunch
   * callers should disable this because the relaunch warms the same binary.
   */
  warmAfterInstall?: boolean;
  /** Cancels the run in any state before the binary is replaced. */
  signal?: AbortSignal;
}

const SIGNALS_TO_FORWARD: NodeJS.Signals[] =
  process.platform === 'win32'
    ? (['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK', 'SIGQUIT'] as const)
    : (['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const);

const BINARY_WARMUP_TIMEOUT_MS = 5_000;

const TRANSFER_DIR_PATTERN = /^download-(\d+)-/;
const SWEEP_LOCK_WAIT_MS = 2_000;
const LOCK_RELEASE_RETRY = {
  retries: Infinity,
  delay: 1_000,
  exponentialBackoff: true,
  backoffFactor: 2,
  maxDelay: 30_000,
  jitter: false,
} as const satisfies RetrySchedule;

// Parented by whichever operation is active when the install runs, so the CLI
// startup installer and `droid update` both nest these without extra wiring.
function openUpdatePhase(phase: StartupPhase): StartupOperationScope {
  return getStartupTraceRecorder().openOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase,
  });
}

/**
 * Updater handles checking for new versions, downloading updates, and installing them.
 * Configurable for different applications and distribution methods.
 */
export class Updater {
  private currentVersion: SemVer;

  private platform: UpdatePlatform;

  private arch: UpdateArch;

  private stagedUpdatePath?: string;

  private stagedUpdateVersion?: string;

  private config: UpdaterConfig;

  public constructor(config: UpdaterConfig) {
    this.config = config;
    this.currentVersion = new SemVer(config.currentVersion);

    // Detect platform
    switch (process.platform) {
      case 'darwin':
        this.platform = UpdatePlatform.Darwin;
        break;
      case 'linux':
        this.platform = UpdatePlatform.Linux;
        break;
      case 'win32':
        this.platform = UpdatePlatform.Windows;
        break;
      default:
        throw new MetaError('Unsupported platform', {
          platform: process.platform,
        });
    }

    // Detect architecture
    this.arch = process.arch === 'arm64' ? UpdateArch.Arm64 : UpdateArch.X64;

    // Determine arch based on build-time flag
    // Baseline builds stay on the baseline channel, regular builds stay on regular channel
    if (this.arch === UpdateArch.X64 && isBaselineBuild()) {
      this.arch = UpdateArch.X64Baseline;
      logInfo('Using baseline update channel', {
        platform: this.platform,
        arch: this.arch,
      });
    }

    logInfo('Updater initialized', {
      currentVersion: this.currentVersion.version,
      platform: this.platform,
      arch: this.arch,
    });
  }

  getCurrentVersion(): string {
    return this.currentVersion.version;
  }

  /**
   * Check if the install directory (where the current binary lives) is writable.
   * Returns false when the binary is installed in a read-only location
   * (e.g. /usr/local/bin owned by root in a container), which means the update
   * would always fail with EACCES at rename/copy time.
   *
   * On Windows, updates are staged as pending and applied on next restart,
   * so write permission to the install directory is not required at update time.
   */
  private static async isTargetDirectoryWritable(): Promise<boolean> {
    if (process.platform === 'win32') {
      return true;
    }
    try {
      const targetDir = path.dirname(process.execPath);
      // eslint-disable-next-line no-bitwise -- combining POSIX permission flags
      await fs.access(targetDir, fsConstants.W_OK | fsConstants.X_OK);
      return true;
    } catch (err) {
      logWarn('Target directory not writable for update', { cause: err });
      return false;
    }
  }

  /**
   * Get full download URL by resolving relative path against base URL.
   */
  private getDownloadUrl(relativePath: string): string {
    const config = this.config.remoteConfig;
    if (!config.baseUrl) {
      throw new MetaError('Base URL not configured');
    }
    return new URL(relativePath, config.baseUrl).toString();
  }

  /**
   * Fetch binary download plan from backend API.
   * Returns presigned URLs or a baseUrl depending on environment.
   */
  private async fetchDownloadPlan(
    signal?: AbortSignal,
    version?: string
  ): Promise<BinaryDownloadPlan> {
    const config = this.config.remoteConfig;
    if (!config.apiUrl) {
      throw new MetaError('API URL not configured');
    }

    const binaryName = this.config.binaryName.replace('.exe', '');
    const params = new URLSearchParams({
      binaryName,
      platform: this.platform,
      arch: this.arch,
    });
    if (version !== undefined) {
      params.set('version', version);
    }

    const url = `${config.apiUrl}/api/binary-download-plan?${params}`;

    logInfo('Fetching binary download plan from backend API', {
      url,
      platform: this.platform,
    });

    const response = await fetch(url, { signal });
    if (!response.ok) {
      throw new MetaError('Failed to fetch binary download plan', {
        statusCode: response.status,
        statusText: response.statusText,
        url,
      });
    }

    const json: unknown = await response.json();
    return BinaryDownloadPlanSchema.parse(json);
  }

  /**
   * Compare the current version against `/LATEST` and return update info if a new version is available.
   * Returns null if no update is available.
   */
  async checkForUpdates(
    options: { signal?: AbortSignal } = {}
  ): Promise<UpdateInfo | null> {
    options.signal?.throwIfAborted();
    let latestVersionText: string;
    const { remoteConfig } = this.config;

    if (remoteConfig.apiUrl) {
      // API mode: backend resolves version and returns full download URLs
      const plan = await this.fetchDownloadPlan(options.signal);
      latestVersionText = plan.version;
    } else {
      // HTTP/CDN mode: fetch LATEST directly
      const latestUrl = this.getDownloadUrl('LATEST');

      logInfo('Checking for updates via HTTP', {
        currentVersion: this.currentVersion.version,
        url: latestUrl,
        platform: this.platform,
      });

      const response = await fetch(latestUrl, { signal: options.signal });
      if (!response.ok) {
        throw new MetaError('Failed to fetch latest version', {
          statusCode: response.status,
          statusText: response.statusText,
          url: latestUrl,
        });
      }
      latestVersionText = (await response.text()).trim();
    }

    const latestVersion = new SemVer(latestVersionText);

    const versionComparison = latestVersion.compare(this.currentVersion);

    // Skip update only if versions are exactly the same
    if (versionComparison === 0) {
      logInfo('Already on target version', {
        currentVersion: this.currentVersion.version,
        latestVersion: latestVersion.version,
      });
      return null;
    }

    // Construct the subpaths for the UpdateInfo return object
    const releasePath = `releases/${latestVersion.toString()}/${this.platform}/${this.arch}`;
    const binPath = `${releasePath}/${this.config.binaryName}`;
    const checksumFileName = `${this.config.binaryName}.sha256`;
    const checksumPath = `${releasePath}/${checksumFileName}`;

    const isRollback = versionComparison < 0;
    logInfo('Update available', {
      currentVersion: this.currentVersion.version,
      latestVersion: latestVersion.version,
      isRollback,
    });

    return {
      version: latestVersion,
      binPath,
      checksumPath,
      isRollback,
    };
  }

  /**
   * Download and stage an update for later installation.
   */
  async downloadAndStageUpdate(
    updateInfo: UpdateInfo,
    options: { signal?: AbortSignal } = {}
  ): Promise<void> {
    options.signal?.throwIfAborted();

    // Create updates directory within FACTORY_DIR for staging updates
    const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
    const updatesDir =
      this.config.stagingDir || path.join(factoryDir, 'updates');
    await fs.mkdir(updatesDir, { recursive: true });
    await setSecureDirectoryPermissions(updatesDir);
    await Updater.sweepAbandonedTransfers(updatesDir);
    // Each transfer stages into its own directory: other processes share
    // updatesDir, and a pending Windows binary must outlive this process.
    const transferDir = await fs.mkdtemp(
      path.join(updatesDir, `download-${process.pid}-`)
    );

    if (this.config.onStateChange) {
      this.config.onStateChange({ type: UpdaterStateType.Downloading });
    }

    logInfo('Downloading update', {
      version: updateInfo.version.version,
    });

    let step: StartupOperationScope | undefined;
    try {
      // Resolve download URLs based on mode
      let binUrl: string;
      let checksumUrl: string;

      if (this.config.remoteConfig.apiUrl) {
        // API mode: use resolved URLs from backend
        const plan = await this.fetchDownloadPlan(
          options.signal,
          updateInfo.version.version
        );
        if (plan.version !== updateInfo.version.version) {
          throw new MetaError('Download plan version mismatch', {
            version: updateInfo.version.version,
            latestVersion: plan.version,
          });
        }
        binUrl = plan.binaryUrl;
        checksumUrl = plan.checksumUrl;
      } else {
        // Direct baseUrl mode (production CDN)
        binUrl = this.getDownloadUrl(updateInfo.binPath);
        checksumUrl = this.getDownloadUrl(updateInfo.checksumPath);
      }

      // 1. Download the binary file
      logInfo('Downloading update binary', {
        version: updateInfo.version.version,
      });

      step = openUpdatePhase(StartupPhase.UpdateDownload);
      const requestedAt = performance.now();
      let ttfbMs: number | undefined;
      // Stream the payload to disk and hash it incrementally. Buffering the
      // whole binary (`arrayBuffer` + a one-shot sha256 over ~300MB) blocks
      // the host process's event loop for hundreds of milliseconds, which
      // shows up as typing latency in the TUI while a background update runs.
      //
      // A dropped connection mid-body continues the same transfer from the
      // bytes already staged (Range + If-Range), so the state below outlives
      // each individual request.
      const tempBinPath = path.join(transferDir, this.config.binaryName);
      const onDownloadProgress = this.config.onDownloadProgress;
      let hash = createHash('sha256');
      let receivedBytes = 0;
      let furthestStagedBytes = 0;
      let validator: string | null = null;
      let totalBytes: number | undefined;
      let lastProgressAt = 0;
      let fileHandle: fs.FileHandle | undefined;
      let failuresSinceProgress = 0;

      // Only errors thrown by the transport awaits below are retried. They
      // are identified by where they were thrown, not by class or message:
      // a TypeError from a file write or the progress callback stays fatal.
      const transportFailures = new WeakSet<object>();
      const markTransportFailure = (error: unknown): never => {
        if (typeof error === 'object' && error !== null) {
          transportFailures.add(error);
        }
        failuresSinceProgress += 1;
        throw error;
      };
      const isRetryableTransportFailure = (error: unknown): boolean =>
        typeof error === 'object' &&
        error !== null &&
        transportFailures.has(error) &&
        !options.signal?.aborted;
      const logRetry = (cause: unknown) => {
        logWarn('Update download interrupted; retrying', {
          version: updateInfo.version.version,
          size: receivedBytes,
          cause,
        });
      };
      // fetch decodes compressed responses: Content-Length counts encoded
      // bytes and a Range offset in decoded bytes would address the wrong
      // representation, so neither is usable unless the body is identity.
      const isIdentityEncoded = (headers: Headers) => {
        const encoding = headers.get('content-encoding');
        return !encoding || encoding === 'identity';
      };

      const downloadSegment = async () => {
        const rangeHeaders =
          receivedBytes > 0 && validator !== null
            ? { range: `bytes=${receivedBytes}-`, 'if-range': validator }
            : undefined;
        const binResponse = await fetch(binUrl, {
          signal: options.signal,
          headers: rangeHeaders,
        }).catch(markTransportFailure);
        ttfbMs ??= Math.round(performance.now() - requestedAt);
        // Only a full body (200) or the continuation we asked for (206 whose
        // Content-Range starts at receivedBytes) is admitted.
        const resumedRange =
          binResponse.status === 206 && rangeHeaders !== undefined
            ? /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(
                binResponse.headers.get('content-range') ?? ''
              )
            : null;
        if (
          binResponse.status !== 200 &&
          (resumedRange === null || Number(resumedRange[1]) !== receivedBytes)
        ) {
          throw new MetaError('Failed to download update binary', {
            statusCode: binResponse.status,
            statusText: binResponse.statusText,
            url: binUrl,
          });
        }
        if (!binResponse.body) {
          throw new MetaError('Update binary response had no body', {
            url: binUrl,
          });
        }
        fileHandle ??= await fs.open(tempBinPath, 'w');

        if (resumedRange !== null) {
          if (resumedRange[2] !== '*') {
            totalBytes = Number(resumedRange[2]);
          }
        } else {
          // A full body after a resume request means the server changed the
          // file (If-Range mismatch) or ignored the range: start over.
          if (receivedBytes > 0) {
            await fileHandle.truncate(0);
            hash = createHash('sha256');
            receivedBytes = 0;
          }
          const etag = binResponse.headers.get('etag');
          // A weak ETag is not a valid If-Range validator.
          validator =
            etag !== null &&
            !etag.startsWith('W/') &&
            isIdentityEncoded(binResponse.headers)
              ? etag
              : null;
          if (onDownloadProgress) {
            const contentLength = Number(
              binResponse.headers.get('content-length')
            );
            totalBytes =
              Number.isSafeInteger(contentLength) &&
              contentLength > 0 &&
              isIdentityEncoded(binResponse.headers)
                ? contentLength
                : undefined;
            lastProgressAt = Date.now();
          }
        }

        const reader = binResponse.body.getReader();
        while (true) {
          const { done, value } = await reader
            .read()
            .catch(markTransportFailure);
          if (done) break;
          if (value !== undefined && value.byteLength > 0) {
            hash.update(value);
            // FileHandle.write() may legally persist fewer bytes than asked;
            // the digest must only ever cover bytes that reached the staging
            // file, so retry the remainder until the chunk is fully written.
            // Positions are explicit because a restart rewinds to byte 0.
            let written = 0;
            while (written < value.byteLength) {
              const { bytesWritten } = await fileHandle.write(
                value,
                written,
                value.byteLength - written,
                receivedBytes + written
              );
              if (bytesWritten <= 0) {
                throw new MetaError('Failed to write update binary chunk', {
                  path: tempBinPath,
                });
              }
              written += bytesWritten;
            }
            receivedBytes += written;
            // A restart re-delivers bytes that were just discarded; only
            // bytes past the furthest staged offset count as progress.
            if (receivedBytes > furthestStagedBytes) {
              furthestStagedBytes = receivedBytes;
              failuresSinceProgress = 0;
            }
            if (onDownloadProgress) {
              const now = Date.now();
              if (now - lastProgressAt >= 1000) {
                onDownloadProgress({
                  downloadedBytes: receivedBytes,
                  totalBytes,
                });
                lastProgressAt = now;
              }
            }
          }
        }
      };

      try {
        await retry(downloadSegment, {
          retries: Number.POSITIVE_INFINITY,
          signal: options.signal,
          logRetryWarnings: false,
          isRetryableError: (error) =>
            isRetryableTransportFailure(error) && failuresSinceProgress < 5,
          getDelay: () =>
            Math.min(2000 * 2 ** (failuresSinceProgress - 1), 16_000) *
            (0.5 + Math.random() * 0.5),
          onBeforeRetry: logRetry,
        })();
      } finally {
        await fileHandle?.close();
      }
      onDownloadProgress?.({ downloadedBytes: receivedBytes, totalBytes });
      step.end({
        outcome: StartupOperationOutcome.Success,
        attributes: {
          [SpanAttribute.FACTORY_UPDATE_BYTES]: receivedBytes,
          [SpanAttribute.FACTORY_UPDATE_TTFB_MS]: ttfbMs,
        },
      });

      // 2. Download and verify checksum
      step = openUpdatePhase(StartupPhase.UpdateVerify);
      if (this.config.onStateChange) {
        this.config.onStateChange({ type: UpdaterStateType.Verifying });
      }

      logInfo('Downloading and verifying checksum');

      const checksumText = await retry(
        async () => {
          const checksumResponse = await fetch(checksumUrl, {
            signal: options.signal,
          }).catch(markTransportFailure);
          if (!checksumResponse.ok) {
            throw new MetaError('Failed to download update checksum', {
              statusCode: checksumResponse.status,
              statusText: checksumResponse.statusText,
              url: checksumUrl,
            });
          }
          return checksumResponse.text().catch(markTransportFailure);
        },
        {
          retries: 5,
          delay: 1000,
          exponentialBackoff: true,
          maxDelay: 16_000,
          jitter: true,
          signal: options.signal,
          logRetryWarnings: false,
          isRetryableError: isRetryableTransportFailure,
          onBeforeRetry: logRetry,
        }
      )();

      const expectedChecksum = checksumText.trim().split(' ')[0];
      const actualChecksum = hash.digest('hex');

      if (expectedChecksum !== actualChecksum) {
        throw new MetaError('Checksum verification failed', {
          checksumExpected: expectedChecksum,
          checksumActual: actualChecksum,
        });
      }

      step.end({ outcome: StartupOperationOutcome.Success });

      // 3. Copy file permissions from current executable
      step = openUpdatePhase(StartupPhase.UpdateStage);
      const currentStats = await fs.stat(process.execPath);
      await fs.chmod(tempBinPath, currentStats.mode);
      step.end({ outcome: StartupOperationOutcome.Success });

      // Store the staged update path and version for applyUpdate()
      this.stagedUpdatePath = tempBinPath;
      this.stagedUpdateVersion = updateInfo.version.version;

      logInfo('Update staged successfully', {
        path: this.stagedUpdatePath,
        version: this.stagedUpdateVersion,
      });
    } catch (error) {
      step?.end({
        outcome:
          options.signal?.aborted && isAbortError(error)
            ? StartupOperationOutcome.Cancelled
            : StartupOperationOutcome.Error,
      });
      // Cleanup on error - legitimate recovery logic
      logWarn('Failed to download and stage update', {
        version: updateInfo.version.version,
        cause: error,
      });
      await fs.rm(transferDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async cleanupStagedUpdate(): Promise<void> {
    const stagedPath = this.stagedUpdatePath;
    this.stagedUpdatePath = undefined;
    this.stagedUpdateVersion = undefined;
    if (stagedPath) {
      await fs.rm(path.dirname(stagedPath), { recursive: true, force: true });
    }
  }

  /**
   * Cross-process lock: a sweep never reclaims a live publisher's transfer,
   * and the startup applier only acts on the marker it read under it.
   */
  private static async lockMarkerSlot(
    updatesDir: string,
    // The startup applier holds the lock while copying a ~300 MB binary.
    waitMs = 60_000
  ): Promise<() => Promise<void>> {
    const lockPath = path.join(updatesDir, 'pending-update.lock');
    const token = await acquireFileLock(lockPath, { waitMs });
    let releasing: Promise<void> | undefined;
    return () => {
      releasing ??= Updater.releaseMarkerSlot(lockPath, token);
      return releasing;
    };
  }

  /**
   * Resolves after the first release attempt; a failed release never undoes
   * the work done under the lock. acquireFileLock never reclaims a live
   * process's lock, so the holder keeps retrying until the release lands:
   * waiters in this and other processes are already polling for it. The
   * timer is unref'd because an exit frees the lock too (its owner is dead).
   */
  private static async releaseMarkerSlot(
    lockPath: string,
    token: string
  ): Promise<void> {
    let failures = 0;
    const attempt = (): Promise<void> =>
      releaseFileLock(lockPath, token).catch((releaseErr: unknown) => {
        const delay =
          nextRetryDelay(LOCK_RELEASE_RETRY, releaseErr, failures) ??
          LOCK_RELEASE_RETRY.maxDelay;
        failures += 1;
        logWarn('Failed to release pending update lock; retrying', {
          count: failures,
          cause: releaseErr,
        });
        setTimeout(() => {
          void attempt();
        }, delay).unref();
      });
    await attempt();
  }

  /**
   * Remove transfer directories whose owning process is gone, except the one
   * the pending Windows marker points into: that marker outlives the process
   * that staged it by design. Best-effort, like cleanupStalePreservedBinaries.
   */
  private static async sweepAbandonedTransfers(
    updatesDir: string
  ): Promise<void> {
    let unlock: (() => Promise<void>) | undefined;
    try {
      unlock = await Updater.lockMarkerSlot(updatesDir, SWEEP_LOCK_WAIT_MS);
      const [entries, marker] = await Promise.all([
        fs.readdir(updatesDir),
        readPendingUpdateMarker(updatesDir, { throwOnReadError: true }),
      ]);
      const pendingDir = marker ? path.dirname(marker.stagedPath) : undefined;
      await Promise.all(
        entries.map(async (name) => {
          const pid = TRANSFER_DIR_PATTERN.exec(name)?.[1];
          const dir = path.join(updatesDir, name);
          if (
            pid === undefined ||
            dir === pendingDir ||
            isProcessAlive(Number(pid))
          ) {
            return;
          }
          try {
            await fs.rm(dir, { recursive: true, force: true });
          } catch (entryErr) {
            logWarn('Failed to remove abandoned update transfer', {
              path: dir,
              cause: entryErr,
            });
          }
        })
      );
    } catch (sweepErr) {
      logWarn('Failed to sweep abandoned update transfers', {
        cause: sweepErr,
      });
    } finally {
      await unlock?.();
    }
  }

  /**
   * Remove a staged binary recorded by a pending marker: its transfer
   * directory when that is directly under updatesDir, otherwise (a marker from
   * an older updater pointing into the shared updatesDir) only the file.
   */
  private static async discardStagedBinary(
    updatesDir: string,
    stagedPath: string
  ): Promise<void> {
    const transferDir = path.dirname(stagedPath);
    const owned =
      path.dirname(transferDir) === updatesDir ? transferDir : stagedPath;
    await fs
      .rm(owned, { recursive: true, force: true })
      .catch((rmErr: unknown) => {
        logWarn('Failed to remove discarded staged update', {
          path: owned,
          cause: rmErr,
        });
      });
  }

  /**
   * Run the installed executable once so the OS can populate its file and
   * executable caches before the user's next launch.
   *
   * POSIX only: Windows applies its pending update during the next startup,
   * so that startup itself is the first execution of the installed binary.
   */
  private static async warmInstalledBinary(
    executablePath: string
  ): Promise<StartupOperationOutcome> {
    return new Promise<StartupOperationOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (outcome: StartupOperationOutcome) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(outcome);
      };

      try {
        const child = spawn(executablePath, ['--version'], {
          shell: false,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();

        child.once('error', (error) => {
          if (settled) return;
          logWarn('Failed to warm installed binary', {
            cause: error,
          });
          finish(StartupOperationOutcome.Error);
        });
        child.once('exit', (code, signal) => {
          if (settled) return;
          if (code !== 0) {
            logWarn('Installed binary warm-up exited unsuccessfully', {
              exitCode: code,
              signal,
            });
          }
          finish(
            code === 0
              ? StartupOperationOutcome.Success
              : StartupOperationOutcome.Error
          );
        });

        timer = setTimeout(() => {
          logWarn('Installed binary warm-up timed out', {
            timeout: BINARY_WARMUP_TIMEOUT_MS,
          });
          try {
            child.kill();
          } catch (error) {
            logWarn('Failed to stop timed-out binary warm-up', {
              cause: error,
            });
          }
          finish(StartupOperationOutcome.Timeout);
        }, BINARY_WARMUP_TIMEOUT_MS);
      } catch (error) {
        logWarn('Failed to start installed binary warm-up', {
          cause: error,
        });
        finish(StartupOperationOutcome.Error);
      }
    });
  }

  /**
   * Apply a previously staged update using atomic file replacement.
   * This method implements cross-platform atomic binary replacement strategies.
   * Returns true if update was applied and false otherwise.
   */
  async applyUpdate(
    options: { warmAfterInstall?: boolean } = {}
  ): Promise<boolean> {
    const { warmAfterInstall = true } = options;
    if (!this.stagedUpdatePath) {
      throw new MetaError(
        'No update has been staged. Call downloadAndStageUpdate() first.'
      );
    }

    const currentExecutablePath = process.execPath;

    // Make sure that we only apply the update against the correct binary to prevent us from accidentally
    // overwriting the wrong executable when running in dev mode.
    if (
      path.basename(currentExecutablePath) !==
      path.basename(this.stagedUpdatePath)
    ) {
      throw new MetaError(
        'Should have skipped update - executable name mismatch (development mode)',
        {
          currentExecutable: currentExecutablePath,
          stagedExecutable: this.stagedUpdatePath,
        }
      );
    }

    if (this.config.onStateChange) {
      this.config.onStateChange({ type: UpdaterStateType.Installing });
    }

    let step: StartupOperationScope | undefined;
    try {
      if (this.platform === UpdatePlatform.Windows) {
        // Windows strategy: Stage update and defer installation to next startup.
        // Windows locks running executables, making in-place updates impossible.
        // Instead, we write a pending update marker that will be applied on next CLI startup.
        const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
        const updatesDir =
          this.config.stagingDir || path.join(factoryDir, 'updates');

        const marker: PendingUpdateMarker = {
          version: this.stagedUpdateVersion || 'unknown',
          stagedPath: this.stagedUpdatePath,
          targetPath: currentExecutablePath,
          createdAt: new Date().toISOString(),
        };

        step = openUpdatePhase(StartupPhase.UpdateSwap);
        const unlock = await Updater.lockMarkerSlot(updatesDir);
        try {
          await writePendingUpdateMarker(updatesDir, marker);
          // The marker owns the staged binary now; never reclaim it as ours.
          this.stagedUpdatePath = undefined;
          this.stagedUpdateVersion = undefined;
        } finally {
          await unlock();
        }
        step.end({
          outcome: StartupOperationOutcome.Success,
          attributes: {
            [SpanAttribute.FACTORY_UPDATE_SWAP_METHOD]: 'pending_marker',
          },
        });

        logInfo(
          'Windows update staged as pending - will apply on next restart',
          {
            version: marker.version,
            sourcePath: marker.stagedPath,
            targetPath: marker.targetPath,
          }
        );

        // Emit pending install state for UI feedback
        if (this.config.onStateChange) {
          this.config.onStateChange({
            type: UpdaterStateType.PendingInstall,
            version: marker.version,
          });
        }

        // Return false to indicate update is pending, not applied
        return false;
      }
      // POSIX (Linux/macOS) strategy: Direct atomic rename
      // The running process continues using the old inode. Before we replace
      // the on-disk binary, copy the currently-running executable to a temp
      // directory and point FACTORY_DROID_BINARY at it so any child processes
      // we spawn after this update (subagents, daemon, exec runners) keep
      // using the same version as this TUI for the rest of its lifetime.
      step = openUpdatePhase(StartupPhase.UpdatePreserve);
      const preserveResult = await preserveCurrentBinary();
      step.end({
        outcome:
          preserveResult === PreservedBinaryResult.Failed
            ? StartupOperationOutcome.Error
            : StartupOperationOutcome.Success,
        attributes: {
          [SpanAttribute.FACTORY_UPDATE_PRESERVE_RESULT]: preserveResult,
        },
      });
      step = openUpdatePhase(StartupPhase.UpdateSwap);
      let swapMethod: 'rename' | 'copy' = 'rename';
      try {
        await fs.rename(this.stagedUpdatePath, currentExecutablePath);
      } catch (error) {
        // EXDEV: cross-device link not permitted - staged dir and target are on different filesystems
        // Fallback: copy to a sibling only this process writes, then rename it
        // over the target: no ETXTBSY, no shared inode with other installers.
        logWarn('Rename failed during update apply', { cause: error });
        if (isErrnoException(error) && error.code === 'EXDEV') {
          logInfo('Cross-device rename failed, using copy fallback', {
            sourcePath: this.stagedUpdatePath,
            targetPath: currentExecutablePath,
          });
          swapMethod = 'copy';
          const siblingPath = `${currentExecutablePath}.${process.pid}.update`;
          // Preserve mode bits from staged binary before copying
          const stagedStats = await fs.stat(this.stagedUpdatePath);
          try {
            await fs.copyFile(this.stagedUpdatePath, siblingPath);
            await fs.chmod(siblingPath, stagedStats.mode);
            await fs.rename(siblingPath, currentExecutablePath);
          } catch (copyError) {
            logWarn('Copy failed during update apply', { cause: copyError });
            await fs
              .rm(siblingPath, { force: true })
              .catch((rmErr: unknown) => {
                logWarn('Failed to remove update copy sibling', {
                  path: siblingPath,
                  cause: rmErr,
                });
              });
            throw copyError;
          }
          await fs.unlink(this.stagedUpdatePath);
        } else {
          throw error;
        }
      }

      // Ensure executable permissions are set
      await setExecutablePermissions(currentExecutablePath);
      step.end({
        outcome: StartupOperationOutcome.Success,
        attributes: { [SpanAttribute.FACTORY_UPDATE_SWAP_METHOD]: swapMethod },
      });

      // Cleanup staged path reference and this transfer's directory
      const transferDir = path.dirname(this.stagedUpdatePath);
      this.stagedUpdatePath = undefined;
      await fs.rm(transferDir, { recursive: true, force: true });

      if (warmAfterInstall) {
        step = openUpdatePhase(StartupPhase.UpdateWarm);
        step.end({
          outcome: await Updater.warmInstalledBinary(currentExecutablePath),
        });
      }
    } catch (error) {
      step?.end({ outcome: StartupOperationOutcome.Error });
      logWarn('Failed to apply update', {
        platform: this.platform,
        cause: error,
        targetPath: currentExecutablePath,
        sourcePath: this.stagedUpdatePath,
      });
      throw error;
    }

    return true;
  }

  private emitCompleteState(version: string, skipped: boolean): void {
    if (this.config.onStateChange) {
      this.config.onStateChange({
        type: UpdaterStateType.Complete,
        version,
        skipped,
      });
    }
  }

  private shouldSkipRollback(updateInfo: UpdateInfo, context: string): boolean {
    if (!updateInfo.isRollback || !this.config.skipRollbacks) {
      return false;
    }
    logInfo('Rollback detected but rollbacks are disabled', {
      caller: context,
      currentVersion: this.currentVersion.version,
      latestVersion: updateInfo.version.version,
    });
    this.emitCompleteState(updateInfo.version.version, true);
    return true;
  }

  private async shouldSkipNotWritable(
    updateInfo: UpdateInfo,
    caller: string
  ): Promise<boolean> {
    if (await Updater.isTargetDirectoryWritable()) {
      return false;
    }
    logInfo('Skipping update - install directory not writable', {
      caller,
      directory: path.dirname(process.execPath),
      version: updateInfo.version.version,
    });
    this.emitCompleteState(updateInfo.version.version, true);
    return true;
  }

  private async runStagedUpdateFlow({
    updateInfo,
    caller,
    extraSuccessMetadata,
    signal,
    warmAfterInstall,
  }: {
    updateInfo: UpdateInfo;
    caller: string;
    extraSuccessMetadata?: Record<string, unknown>;
    signal?: AbortSignal;
    warmAfterInstall: boolean;
  }): Promise<UpdateOutcome.Updated | UpdateOutcome.PendingRestart> {
    signal?.throwIfAborted();

    if (this.config.onStateChange) {
      this.config.onStateChange({
        type: UpdaterStateType.UpdateAvailable,
        version: updateInfo.version.version,
      });
    }

    await this.downloadAndStageUpdate(updateInfo, { signal });

    // Last cancellation point: applyUpdate mutates the target binary.
    signal?.throwIfAborted();

    const updated = await this.applyUpdate({ warmAfterInstall });

    if (!updated) {
      logInfo('Update staged as pending (Windows)', {
        caller,
        currentVersion: this.currentVersion.version,
        latestVersion: updateInfo.version.version,
        platform: this.platform,
      });
      return UpdateOutcome.PendingRestart;
    }

    this.emitCompleteState(updateInfo.version.version, false);

    logInfo('Update completed successfully', {
      caller,
      currentVersion: this.currentVersion.version,
      latestVersion: updateInfo.version.version,
      platform: this.platform,
      ...extraSuccessMetadata,
    });

    return UpdateOutcome.Updated;
  }

  private emitErrorState(error: unknown): void {
    if (this.config.onStateChange) {
      this.config.onStateChange({
        type: UpdaterStateType.Error,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  /**
   * Classifies a failed run as Cancelled when its caller aborted it, removing
   * the staging directory so the next attempt starts clean. Only aborts we
   * requested count: a genuine network failure with an "aborted"-shaped
   * message must stay an Error.
   */
  private async settleCancelledUpdate(
    error: unknown,
    signal: AbortSignal | undefined,
    latestVersion: string | undefined
  ): Promise<UpdateOutcome.Cancelled | undefined> {
    if (!signal?.aborted || !isAbortError(error)) return undefined;
    await this.cleanupStagedUpdate().catch((cleanupError) => {
      logWarn('Failed to clean up cancelled update', {
        cause: cleanupError,
      });
    });
    logInfo('Update cancelled', {
      currentVersion: this.currentVersion.version,
      latestVersion,
      platform: this.platform,
    });
    return UpdateOutcome.Cancelled;
  }

  /**
   * Starts the installed binary as this process's successor unless the run
   * was cancelled meanwhile. Checked at the launch itself, so an abort that
   * lands during any work between the install and here still holds: a
   * process told to stop must not start its replacement.
   */
  private async relaunchUnlessCancelled(
    signal: AbortSignal | undefined
  ): Promise<void> {
    if (signal?.aborted) {
      logInfo(
        'Update applied after cancellation was requested; not restarting'
      );
      return;
    }
    await Updater.launchUpdatedAsChild(this.config.relaunchArgs);
  }

  /**
   * Download, stage, and apply an update with optional process restart.
   * This method is useful when you want fine-grained control over the update process.
   *
   * @param updateInfo - Update information from checkForUpdates()
   * @param options - Options for the update process
   * @param options.launchUpdatedAsChild - Whether to relaunch the process after applying the update (default: true)
   * @param options.warmAfterInstall - Whether to run the installed binary once before returning (default: true unless immediately relaunching)
   * @param options.signal - Cancels the run in any state before the binary is replaced; an abort after that lets the install finish but skips the relaunch
   * @returns The outcome of the update process
   */
  async performUpdate(
    updateInfo: UpdateInfo,
    options?: UpdateLaunchOptions
  ): Promise<UpdateOutcome> {
    const {
      launchUpdatedAsChild = true,
      signal,
      warmAfterInstall = !launchUpdatedAsChild,
    } = options || {};

    try {
      signal?.throwIfAborted();

      if (this.shouldSkipRollback(updateInfo, 'perform update')) {
        return UpdateOutcome.Skipped;
      }

      if (await this.shouldSkipNotWritable(updateInfo, 'perform update')) {
        return UpdateOutcome.Skipped;
      }

      const outcome = await this.runStagedUpdateFlow({
        updateInfo,
        caller: 'perform update',
        signal,
        warmAfterInstall,
      });

      if (outcome === UpdateOutcome.Updated && launchUpdatedAsChild) {
        await this.relaunchUnlessCancelled(signal);
      }

      return outcome;
    } catch (error) {
      const cancelled = await this.settleCancelledUpdate(
        error,
        signal,
        updateInfo.version.version
      );
      if (cancelled) return cancelled;

      this.emitErrorState(error);

      logException(error, 'Update failed', {
        currentVersion: this.currentVersion.version,
        platform: this.platform,
      });

      return UpdateOutcome.Error;
    }
  }

  /**
   * Run the complete auto-update process.
   * This method handles all errors internally and reports them via onStateChange callback.
   * @param options.launchUpdatedAsChild - Whether to relaunch the updated binary as a child after applying the update (default: true)
   * @param options.warmAfterInstall - Whether to run the installed binary once before returning (default: true unless immediately relaunching)
   * @param options.signal - Cancels the run in any state before the binary is replaced; an abort after that lets the install finish but skips the relaunch
   * @returns The outcome of the update process for metrics reporting
   */
  async runAutoUpdate(options?: UpdateLaunchOptions): Promise<UpdateOutcome> {
    const {
      launchUpdatedAsChild = true,
      signal,
      warmAfterInstall = !launchUpdatedAsChild,
    } = options || {};
    let updateInfo: UpdateInfo | null = null;

    try {
      // Skip auto-update if executable name doesn't match (development mode)
      // Same check as in applyUpdate() to avoid downloading when we won't apply
      if (path.basename(process.execPath) !== this.config.binaryName) {
        logInfo(
          'Skipping auto-update - executable name mismatch (development mode)',
          {
            currentExecutable: process.execPath,
            stagedExecutable: this.config.binaryName,
          }
        );
        if (this.config.onStateChange) {
          this.config.onStateChange({ type: UpdaterStateType.NoUpdate });
        }
        return UpdateOutcome.NoUpdate;
      }

      logInfo('Starting auto-update', {
        currentVersion: this.currentVersion.version,
        platform: this.platform,
        arch: this.arch,
      });

      if (this.config.onStateChange) {
        this.config.onStateChange({ type: UpdaterStateType.Checking });
      }

      updateInfo = await this.checkForUpdates({ signal });
      if (!updateInfo) {
        // No update available
        if (this.config.onStateChange) {
          this.config.onStateChange({ type: UpdaterStateType.NoUpdate });
        }
        return UpdateOutcome.NoUpdate;
      }

      if (this.shouldSkipRollback(updateInfo, 'check for updates')) {
        return UpdateOutcome.Skipped;
      }

      if (await this.shouldSkipNotWritable(updateInfo, 'check for updates')) {
        return UpdateOutcome.Skipped;
      }

      const outcome = await this.runStagedUpdateFlow({
        updateInfo,
        caller: 'check for updates',
        extraSuccessMetadata: { succeeded: true },
        signal,
        warmAfterInstall,
      });

      if (outcome === UpdateOutcome.PendingRestart) {
        return outcome;
      }

      // Flush logs/telemetry before restarting. Pre-restart work only serves
      // a restart, and an install-time abort already rules one out.
      if (this.config.onBeforeRestart && !signal?.aborted) {
        try {
          await this.config.onBeforeRestart();
        } catch (err) {
          logWarn('Pre-restart flush failed', { cause: err });
        }
      }

      if (launchUpdatedAsChild) {
        await this.relaunchUnlessCancelled(signal);
      }
      return UpdateOutcome.Updated;
    } catch (error) {
      const cancelled = await this.settleCancelledUpdate(
        error,
        signal,
        updateInfo?.version.version
      );
      if (cancelled) return cancelled;

      this.emitErrorState(error);

      // Log the error but don't throw - this is a background operation
      logException(error, 'Auto-update failed', {
        currentVersion: this.currentVersion.version,
        platform: this.platform,
        succeeded: false,
      });

      return UpdateOutcome.Error;
    }
  }

  /**
   * Relaunch after the caller surrenders its terminal. By default, reuse argv.
   * This method spawns a child process and keeps the parent alive as a TTY
   * shim that forwards signals and exits when the child exits.
   */
  public static async launchUpdatedAsChild(
    args: readonly string[] = process.argv.slice(2)
  ): Promise<void> {
    const currentExecutablePath = process.execPath;
    const childEnv = getRestartChildEnvironment();

    logInfo('Restarting process', {
      currentExecutable: currentExecutablePath,
      cwd: process.cwd(),
    });

    try {
      // Stay parked as the TTY shim; only a spawn failure rejects this promise.
      await new Promise<never>((_resolve, reject) => {
        const child = spawn(currentExecutablePath, args, {
          detached: false,
          stdio: 'inherit',
          cwd: process.cwd(),
          env: childEnv,
        });

        const forward = (signal: NodeJS.Signals) => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill(signal);
            } catch (error) {
              logWarn('Error forwarding signal to child process', {
                signal,
                cause: error,
              });
            }
          }
        };
        SIGNALS_TO_FORWARD.forEach((signal) => process.on(signal, forward));

        child.on('error', (error) => {
          SIGNALS_TO_FORWARD.forEach((sig) => process.off(sig, forward));
          reject(error);
        });
        child.on('exit', (code, signal) => {
          SIGNALS_TO_FORWARD.forEach((sig) => process.off(sig, forward));
          if (signal) {
            try {
              process.kill(process.pid, signal);
            } catch (error) {
              logException(error, 'Failed to forward signal to parent');
            }
          }
          process.exit(code ?? 0);
        });
      });
    } catch (error) {
      logException(error, 'Failed to restart process', {
        currentExecutable: currentExecutablePath,
      });
      process.stderr.write(
        'The process could not restart. Start it again manually. Any saved configuration will be used.\n'
      );
      process.exit(1);
    }
  }

  /**
   * Apply a pending Windows update that was staged during a previous session.
   * This should be called early in startup, before any other operations,
   * when the binary is no longer locked.
   *
   * @returns Object with applied status, version if applied, and optional error
   */
  public static async applyPendingWindowsUpdate(): Promise<{
    applied: boolean;
    version?: string;
    error?: Error;
  }> {
    // Only applicable on Windows
    if (process.platform !== 'win32') {
      return { applied: false };
    }

    const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
    const updatesDir = path.join(factoryDir, 'updates');

    let marker: PendingUpdateMarker | null = null;
    let unlock: (() => Promise<void>) | undefined;
    try {
      // Only lock when an unlocked read finds a marker; the re-read decides.
      if (!(await readPendingUpdateMarker(updatesDir))) {
        return { applied: false };
      }
      unlock = await Updater.lockMarkerSlot(updatesDir);
      marker = await readPendingUpdateMarker(updatesDir);

      if (!marker) {
        return { applied: false };
      }

      // Check if marker is stale (older than MAX_PENDING_UPDATE_AGE_MS)
      const markerAge = Date.now() - new Date(marker.createdAt).getTime();
      if (markerAge > MAX_PENDING_UPDATE_AGE_MS) {
        logWarn('Pending update marker is stale, cleaning up', {
          version: marker.version,
          createdAt: new Date(marker.createdAt).getTime(),
          durationMs: markerAge,
        });
        await deletePendingUpdateMarker(updatesDir);
        await Updater.discardStagedBinary(updatesDir, marker.stagedPath);
        return { applied: false };
      }

      // Check if max retry attempts have been exceeded
      const failedAttempts = marker.failedAttempts ?? 0;
      if (failedAttempts >= MAX_PENDING_UPDATE_ATTEMPTS) {
        logWarn('Pending update exceeded max retry attempts, cleaning up', {
          version: marker.version,
          failedAttempts,
          maxAttempts: MAX_PENDING_UPDATE_ATTEMPTS,
        });
        await deletePendingUpdateMarker(updatesDir);
        await Updater.discardStagedBinary(updatesDir, marker.stagedPath);
        return {
          applied: false,
          error: new MetaError(
            'Pending update failed after max retry attempts',
            {
              failedAttempts,
              maxAttempts: MAX_PENDING_UPDATE_ATTEMPTS,
            }
          ),
        };
      }

      logInfo('Found pending Windows update, applying', {
        version: marker.version,
        path: marker.stagedPath,
        targetPath: marker.targetPath,
        attempt: failedAttempts + 1,
      });

      // Verify staged binary still exists
      const stagedExists = await verifyStagedBinaryExists(marker.stagedPath);
      if (!stagedExists) {
        logWarn('Staged binary not found, cleaning up marker', {
          path: marker.stagedPath,
        });
        await deletePendingUpdateMarker(updatesDir);
        return {
          applied: false,
          error: new Error('Staged binary not found'),
        };
      }

      // Now we can safely apply the update since the old binary is not running
      const backupPath = `${marker.targetPath}.old`;

      // Step 1: Rename current executable to backup with retry logic
      await renameWithRetry(marker.targetPath, backupPath, 'windows');

      try {
        // Step 2: Copy staged update to target location
        await fs.copyFile(marker.stagedPath, marker.targetPath);

        // Ensure executable permissions are set
        await setExecutablePermissions(marker.targetPath);

        // Step 3: Delete the staged update and marker
        await fs.unlink(marker.stagedPath);
        await deletePendingUpdateMarker(updatesDir);
        await Updater.discardStagedBinary(updatesDir, marker.stagedPath);

        // A leftover backup is harmless.
        await fs.unlink(backupPath).catch((unlinkErr: unknown) => {
          logWarn('Failed to remove pending update backup', {
            path: backupPath,
            cause: unlinkErr,
          });
        });

        logInfo('Successfully applied pending Windows update', {
          version: marker.version,
        });

        return { applied: true, version: marker.version };
      } catch (error) {
        // Rollback: restore original executable
        logWarn('Rolling back pending update after failure', {
          path: backupPath,
          targetPath: marker.targetPath,
          cause: error,
        });
        await renameWithRetry(backupPath, marker.targetPath, 'windows');
        throw error;
      }
    } catch (error) {
      // Increment failed attempts counter so we don't retry indefinitely
      const currentAttempts = marker?.failedAttempts ?? 0;
      if (marker) {
        try {
          await writePendingUpdateMarker(updatesDir, {
            ...marker,
            failedAttempts: currentAttempts + 1,
          });
        } catch (err) {
          // Best-effort: if we can't write the marker, the next startup
          // will still read the old one and eventually hit the max retry limit
          logWarn('Failed to update pending update marker', { cause: err });
        }
      }

      logException(error, 'Failed to apply pending Windows update (updater)', {
        attempt: currentAttempts + 1,
        maxAttempts: MAX_PENDING_UPDATE_ATTEMPTS,
      });
      return {
        applied: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    } finally {
      await unlock?.();
    }
  }
}
