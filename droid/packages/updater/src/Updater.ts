import { spawn } from 'child_process';
import { constants, promises as fs } from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';

import { SemVer } from 'semver';

import { FactoryBinaryName } from '@factory/common/cli';
import {
  BinaryDownloadPlanSchema,
  BinaryReleaseUnavailableResponseSchema,
  UPDATE_MANIFEST_FILE_NAME,
  UpdateArch,
  UpdateManifestSchema,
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
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { getErrorCode } from '@factory/utils/errors';
import { isAbortError, retry } from '@factory/utils/function';
import {
  droidBinaryFileName,
  getUpdatePlatform,
  isInstalledDroidBinary,
} from '@factory/utils/updater';

import {
  TransportFailures,
  acquireUpdateLock,
  decodeArtifact,
  decodeMemoryBytes,
  downloadToPart,
  hashFile,
  reserveDecodeMemory,
  sweepUpdateCacheDir,
} from './artifacts';
import { RAW_BINARY_SIZE_LIMIT_FACTOR } from './constants';
import {
  PreservedBinaryResult,
  UpdateOutcome,
  UpdateSkipReason,
  UpdaterStateType,
} from './enums';
import { getRestartChildEnvironment, isBaselineBuild } from './environment';
import {
  DownloadInterruptedError,
  InsufficientMemoryError,
  ReleaseUnavailableError,
  UpdateLockLostError,
  UpdateVerificationError,
} from './errors';
import {
  getNextBinaryPath,
  getWriteProbePath,
  preserveCurrentBinary,
  replaceCurrentBinary,
} from './preservedBinary';
import { setSecureDirectoryPermissions } from './utils/filePermissions';
import { memoryHeadroomBytes } from './utils/memoryHeadroom';

import type {
  DownloadProgress,
  DownloadResult,
  UpdateInfo,
  UpdaterConfig,
  UpdaterState,
} from './types';
import type {
  BinaryDownloadPlan,
  UpdateArtifact,
  UpdateManifest,
  UpdatePlatform,
} from '@factory/common/updater';
import type { Attributes } from '@factory/logging/tracing';

/**
 * Source of the warm-up worker, which posts null once the child spawned, or a
 * WarmFailure carrying the spawn error's message, stack and code, since a
 * structured clone of the error itself drops the code. Spawning blocks the
 * calling thread until the OS has loaded the image, and on Windows that
 * includes the antivirus scan of a freshly installed binary, which takes
 * seconds and would block the TUI for that long on the main thread. Plain
 * JavaScript text for the reason given at the decode worker's source
 * (artifacts/index.ts). Bun throws spawn failures such as ENOEXEC
 * synchronously where Node emits 'error', so both are relayed.
 */
const WARM_WORKER_SOURCE = `
const { parentPort, workerData: executable } = process.getBuiltinModule('node:worker_threads');
const { spawn } = process.getBuiltinModule('node:child_process');
function report(error) {
  parentPort.postMessage({
    message: error instanceof Error ? error.message : String(error),
    stack: error?.stack,
    code: typeof error?.code === 'string' ? error.code : undefined,
  });
}
try {
  const child = spawn(executable, ['--version'], {
    detached: true,
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.once('spawn', () => {
    child.unref();
    parentPort.postMessage(null);
  });
  child.once('error', report);
} catch (error) {
  report(error);
}
`;

/** A warm-up spawn failure as the worker relays it. */
interface WarmFailure {
  message: string;
  stack?: string;
  code?: string;
}

interface PerformUpdateOptions {
  /**
   * Start the installed binary once after replacement, without waiting for
   * it, so first-execution scans happen before the user's next launch.
   * Callers that launch the new binary right away disable this.
   */
  warmAfterInstall?: boolean;
  /** Cancels the run in any state before the binary is replaced. */
  signal?: AbortSignal;
  /** Called once the path holds the release, past every cancellation point. */
  onPublished?: () => void;
}

const SIGNALS_TO_FORWARD: NodeJS.Signals[] =
  process.platform === 'win32'
    ? (['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK', 'SIGQUIT'] as const)
    : (['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const);

/** The CDN answers 403 rather than 404 for a key that does not exist. */
const MISSING_OBJECT_STATUSES = new Set([403, 404]);

/**
 * The manifest is optional, so a slow read must not hold back the raw binary
 * a caller without a deadline of its own (`droid update`) could install.
 */
const MANIFEST_TIMEOUT_MS = 2_000;

/**
 * Write-probe failures that mean the install directory refuses writes. Any
 * other (a full disk, an exhausted quota) would fail the update too, and must
 * report as that failure rather than as a skip.
 */
const UNWRITABLE_DIRECTORY_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

/** Attempts at reading the raw binary's checksum across dropped connections. */
const CHECKSUM_RETRIES = 5;

enum ArtifactKind {
  Delta = 'delta',
  Full = 'full',
  Raw = 'raw',
}

/** A manifest artifact the installed binary is decoded from. */
interface DecodedSource {
  kind: ArtifactKind.Delta | ArtifactKind.Full;
  artifact: UpdateArtifact;
  manifest: UpdateManifest;
}

/** Where the installed binary gets its bytes from. */
type InstallSource = DecodedSource | { kind: ArtifactKind.Raw };

/** One decode of a downloaded part into the staged binary. */
interface DecodeRequest {
  source: DecodedSource;
  partPath: string;
  nextPath: string;
  cacheDir: string;
  /** Present while the download still appends to the part. */
  partComplete?: Promise<void>;
}

/** How a phase whose operation returned ends; the outcome defaults to success. */
interface UpdatePhaseEnd {
  outcome?: StartupOperationOutcome;
  attributes?: Attributes;
}

interface UpdatePhaseOptions<T> {
  endOf?: (result: T) => UpdatePhaseEnd;
  /** A throw after this aborts ends the phase as cancelled, not failed. */
  signal?: AbortSignal;
}

// Parented by whichever operation is active when the install runs, so the CLI
// startup installer and `droid update` both nest these without extra wiring.
async function runUpdatePhase<T>(
  phase: StartupPhase,
  operation: () => Promise<T>,
  { endOf, signal }: UpdatePhaseOptions<T> = {}
): Promise<T> {
  const scope = getStartupTraceRecorder().openOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase,
  });
  try {
    const result = await operation();
    const { outcome = StartupOperationOutcome.Success, attributes } =
      endOf?.(result) ?? {};
    scope.end({ outcome, ...(attributes ? { attributes } : {}) });
    return result;
  } catch (error) {
    scope.end({
      outcome:
        signal?.aborted && isAbortError(error)
          ? StartupOperationOutcome.Cancelled
          : StartupOperationOutcome.Error,
    });
    throw error;
  }
}

/**
 * A decode started this long before its download ends finishes with it: the
 * decoder catches up on the bytes already there (a 300 MB binary decodes in
 * about 1 s) and then only waits on the network.
 */
const DECODE_LEAD_MS = 3_000;

/**
 * A progress listener that reports whether a download of `totalBytes`, at
 * its rate since the previous report, ends within DECODE_LEAD_MS.
 */
function decodeLeadReached(
  totalBytes: number
): (progress: DownloadProgress) => boolean {
  let previous: { bytes: number; at: number } | undefined;
  return ({ downloadedBytes }) => {
    const at = performance.now();
    const last = previous;
    previous = { bytes: downloadedBytes, at };
    const remainingBytes = totalBytes - downloadedBytes;
    // A finished download decodes after its verification instead.
    if (last === undefined || remainingBytes <= 0) return false;
    const bytesPerMs = (downloadedBytes - last.bytes) / (at - last.at);
    return remainingBytes <= bytesPerMs * DECODE_LEAD_MS;
  };
}

/**
 * The release directory name. `SemVer.version` drops build metadata, which
 * mirrors keep to distinguish releases.
 */
export function releaseIdentifier({ version, build }: SemVer): string {
  return build.length > 0 ? `${version}+${build.join('.')}` : version;
}

function downloadAttributes(
  kind: ArtifactKind,
  download: DownloadResult
): Attributes {
  return {
    [SpanAttribute.FACTORY_UPDATE_ARTIFACT_KIND]: kind,
    [SpanAttribute.FACTORY_UPDATE_BYTES]: download.bytes,
    [SpanAttribute.FACTORY_UPDATE_RESUMED_BYTES]: download.resumedBytes,
    [SpanAttribute.FACTORY_UPDATE_TTFB_MS]: download.ttfbMs,
  };
}

/**
 * `json` as an installable manifest, artifact urls resolved against
 * `manifestUrl`. Throws when it is not one, including a version that is not
 * semver or an artifact url that does not resolve.
 */
function parseManifest(json: unknown, manifestUrl: string): UpdateManifest {
  const manifest = UpdateManifestSchema.parse(json);
  const resolve = (artifact: UpdateArtifact): UpdateArtifact => ({
    ...artifact,
    url: new URL(artifact.url, manifestUrl).toString(),
  });
  return {
    ...manifest,
    version: releaseIdentifier(new SemVer(manifest.version)),
    full: resolve(manifest.full),
    deltas: Object.fromEntries(
      Object.entries(manifest.deltas).map(([from, delta]) => [
        from,
        resolve(delta),
      ])
    ),
  };
}

/**
 * Whether a plan response is the 503 a deployment sends when it has no
 * release to serve yet. Other 503s, including a proxy's non-JSON page, are
 * outages and stay failures.
 */
async function isReleaseUnavailableResponse(
  response: Response
): Promise<boolean> {
  if (response.status !== 503) return false;
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  return BinaryReleaseUnavailableResponseSchema.safeParse(body).success;
}

/**
 * Updater handles checking for new versions, downloading updates, and installing them.
 * Configurable for different applications and distribution methods.
 */
export class Updater {
  private currentVersion: SemVer;

  private platform: UpdatePlatform;

  private arch: UpdateArch;

  private config: UpdaterConfig;

  public constructor(config: UpdaterConfig) {
    this.config = config;
    this.currentVersion = new SemVer(config.currentVersion);

    const platform = getUpdatePlatform(process.platform);
    if (!platform) {
      throw new MetaError('Unsupported platform', {
        platform: process.platform,
      });
    }
    this.platform = platform;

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
   * would always fail with EACCES at rename time.
   *
   * Creates a file instead of asking fs.access, which ignores Windows ACLs
   * and so passes for Program Files. The file is created exclusively under
   * an unguessable name, so an entry planted there is never written through.
   * Throws a probe failure that is not a refused write.
   */
  private static async isTargetDirectoryWritable(): Promise<boolean> {
    const probePath = getWriteProbePath();
    try {
      await fs.writeFile(probePath, '', { flag: 'wx' });
    } catch (err) {
      if (!UNWRITABLE_DIRECTORY_CODES.has(getErrorCode(err) ?? '')) throw err;
      logWarn('Target directory not writable for update', { cause: err });
      return false;
    }
    // The write succeeded, so the directory is writable. An antivirus
    // scanner can hold the new probe open; the startup sweep deletes it later.
    await fs.rm(probePath, { force: true }).catch((error: unknown) => {
      logWarn('Failed to delete the install-directory write probe', {
        path: probePath,
        cause: error,
      });
    });
    return true;
  }

  /**
   * Holds the update lock and resumable parts. Never `updates`, which
   * updaters before the update lock delete recursively.
   */
  private getUpdateCacheDir(): string {
    return (
      this.config.stagingDir || getFactoryHomeOperationalPath('update-cache')
    );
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
   * Fetch the binary download plan for `version` (latest when omitted) from
   * the backend API, which returns presigned URLs or public CDN URLs.
   */
  private async fetchDownloadPlan(
    version: string | undefined,
    signal?: AbortSignal
  ): Promise<{ plan: BinaryDownloadPlan; planUrl: string }> {
    const config = this.config.remoteConfig;
    if (!config.apiUrl) {
      throw new MetaError('API URL not configured');
    }

    const params = new URLSearchParams({
      binaryName: FactoryBinaryName.Droid,
      platform: this.platform,
      arch: this.arch,
      includeManifest: 'true',
      ...(version ? { version } : {}),
    });

    const planUrl = `${config.apiUrl}/api/binary-download-plan?${params}`;

    logInfo('Fetching binary download plan from backend API', {
      url: planUrl,
      platform: this.platform,
    });

    const response = await fetch(planUrl, { signal });
    if (await isReleaseUnavailableResponse(response)) {
      throw new ReleaseUnavailableError({ url: planUrl });
    }
    if (!response.ok) {
      throw new MetaError('Failed to fetch binary download plan', {
        statusCode: response.status,
        statusText: response.statusText,
        url: planUrl,
      });
    }

    const json: unknown = await response.json();
    return { plan: BinaryDownloadPlanSchema.parse(json), planUrl };
  }

  private createUpdateInfo(
    versionText: string,
    release: Omit<UpdateInfo, 'version' | 'isRollback'>
  ): UpdateInfo {
    const version = new SemVer(versionText);
    const { manifest } = release;
    if (manifest && releaseIdentifier(version) !== manifest.version) {
      throw new MetaError('Update manifest is for a different version', {
        version: version.version,
        latestVersion: manifest.version,
      });
    }
    // Build metadata has no precedence, so a metadata-only change is not a rollback.
    const isRollback = version.compare(this.currentVersion) < 0;
    logInfo('Update available', {
      currentVersion: this.currentVersion.version,
      latestVersion: version.version,
      isRollback,
    });
    return { version, isRollback, ...release };
  }

  private updateInfoFromPlan(
    plan: BinaryDownloadPlan,
    planUrl: string
  ): UpdateInfo {
    let manifest: UpdateManifest | undefined;
    if (plan.manifest) {
      try {
        manifest = parseManifest(plan.manifest, planUrl);
      } catch (error) {
        logWarn(
          'Download plan has an unusable update manifest; installing the raw binary',
          { cause: error, url: planUrl }
        );
      }
    }
    return this.createUpdateInfo(plan.version, {
      binaryUrl: plan.binaryUrl,
      checksumUrl: plan.checksumUrl,
      ...(manifest ? { manifest } : {}),
    });
  }

  /** Resolve a CDN release, reading its manifest when it was published with one. */
  private async resolveCdnRelease(
    versionText: string,
    signal?: AbortSignal
  ): Promise<UpdateInfo> {
    const releaseUrl = this.getDownloadUrl(
      `releases/${releaseIdentifier(new SemVer(versionText))}/${this.platform}/${this.arch}/`
    );
    const manifestUrl = new URL(
      UPDATE_MANIFEST_FILE_NAME,
      releaseUrl
    ).toString();
    const binaryFileName = droidBinaryFileName(this.platform);
    const release = {
      binaryUrl: new URL(binaryFileName, releaseUrl).toString(),
      checksumUrl: new URL(`${binaryFileName}.sha256`, releaseUrl).toString(),
    };

    const manifest = await Updater.fetchManifest(manifestUrl, signal);
    return this.createUpdateInfo(versionText, {
      ...release,
      ...(manifest ? { manifest } : {}),
    });
  }

  /**
   * Fetch a release manifest, or undefined when the release cannot be read
   * with one: never published (403/404), or unreachable, slower than
   * MANIFEST_TIMEOUT_MS, or malformed. Either way the raw binary is still
   * installable, so only the caller's abort propagates.
   */
  private static async fetchManifest(
    manifestUrl: string,
    signal?: AbortSignal
  ): Promise<UpdateManifest | undefined> {
    const timeout = AbortSignal.timeout(MANIFEST_TIMEOUT_MS);
    try {
      // The signal also aborts the body read below.
      const response = await fetch(manifestUrl, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.ok) {
        return parseManifest(await response.json(), manifestUrl);
      }
      await response.body?.cancel();
      const log = MISSING_OBJECT_STATUSES.has(response.status)
        ? logInfo
        : logWarn;
      log(
        'Release has no readable update manifest; installing the raw binary',
        {
          statusCode: response.status,
          url: manifestUrl,
        }
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      logWarn('Failed to read update manifest; installing the raw binary', {
        cause: error,
        url: manifestUrl,
      });
    }
    return undefined;
  }

  private isCurrentVersion(versionText: string): boolean {
    // `compare()` ignores build metadata, so releases that differ only in
    // metadata compare equal; match the full identifier instead.
    if (
      releaseIdentifier(new SemVer(versionText)) !==
      releaseIdentifier(this.currentVersion)
    ) {
      return false;
    }
    logInfo('Already on target version', {
      currentVersion: this.currentVersion.version,
      latestVersion: versionText,
    });
    return true;
  }

  /**
   * Compare the current version against the latest release and return update info if it differs.
   * Returns null if no update is available.
   */
  async checkForUpdates(
    options: { signal?: AbortSignal } = {}
  ): Promise<UpdateInfo | null> {
    const { signal } = options;
    signal?.throwIfAborted();

    if (this.config.remoteConfig.apiUrl) {
      // API mode: backend resolves the version and returns full download URLs
      const { plan, planUrl } = await this.fetchDownloadPlan(undefined, signal);
      return this.isCurrentVersion(plan.version)
        ? null
        : this.updateInfoFromPlan(plan, planUrl);
    }

    const latestUrl = this.getDownloadUrl('LATEST');
    logInfo('Checking for updates via HTTP', {
      currentVersion: this.currentVersion.version,
      url: latestUrl,
      platform: this.platform,
    });
    const response = await fetch(latestUrl, { signal });
    if (!response.ok) {
      throw new MetaError('Failed to fetch latest version', {
        statusCode: response.status,
        statusText: response.statusText,
        url: latestUrl,
      });
    }
    const latestVersion = (await response.text()).trim();
    return this.isCurrentVersion(latestVersion)
      ? null
      : this.resolveCdnRelease(latestVersion, signal);
  }

  /** Resolve update info for a specific release, e.g. `droid update --version`. */
  async resolveUpdate(version: string): Promise<UpdateInfo> {
    if (this.config.remoteConfig.apiUrl) {
      const { plan, planUrl } = await this.fetchDownloadPlan(version);
      // A backend older than the `version` parameter answers with LATEST.
      if (
        releaseIdentifier(new SemVer(plan.version)) !==
        releaseIdentifier(new SemVer(version))
      ) {
        throw new MetaError(
          'Download plan is for a different version than requested',
          { version, latestVersion: plan.version }
        );
      }
      return this.updateInfoFromPlan(plan, planUrl);
    }
    return await this.resolveCdnRelease(version);
  }

  private emitState(state: UpdaterState): void {
    this.config.onStateChange?.(state);
  }

  /**
   * Download one artifact into its `.part` file, verify it, and write the
   * binary it carries to `nextPath`. Resolves to the part path, which the
   * caller deletes after the swap. Any UpdateVerificationError deletes the
   * part here, so the next attempt downloads it again instead of resuming it.
   */
  private async stageArtifact({
    source,
    fallback,
    updateInfo,
    cacheDir,
    nextPath,
    signal,
  }: {
    source: InstallSource;
    /** Whether this replaces an artifact of the release that failed. */
    fallback: boolean;
    updateInfo: UpdateInfo;
    cacheDir: string;
    nextPath: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const partPath = path.join(cacheDir, this.partName(source, updateInfo));
    // Settles once the download is verified, for a decode started before it
    // ended. Rejected on every failure, which nothing reads when no decode
    // started.
    const partComplete = Promise.withResolvers<void>();
    partComplete.promise.catch(() => undefined);
    const downloadStopped = new AbortController();
    // Whether the binary was staged while the download finished; false when
    // that decode did not fit in memory.
    let stagedAhead: Promise<boolean> | undefined;
    // The early decode a restart from zero rewrote the part under. Its
    // decoder cannot rewind to the new bytes, so its output is discarded and
    // the decode after the download stages the binary; no second early
    // decode starts, since it would race the first for `nextPath`.
    let discardedStage: Promise<boolean> | undefined;
    try {
      const executablePath = process.execPath;
      const { mode, size } = await fs.stat(executablePath);
      // The staged binary is created exclusively, and `nextPath` names this
      // pid, so only a process that died under the same pid (a restarted
      // container) left one behind.
      await fs.rm(nextPath, { force: true });
      const maxBytes =
        source.kind === ArtifactKind.Raw
          ? size * RAW_BINARY_SIZE_LIMIT_FACTOR
          : source.artifact.size;
      // Opened while the download finishes, the stage takes `downloadStopped`
      // and ends cancelled if that download fails or restarts from zero.
      const stage = (
        stageBinary: () => Promise<void>,
        stageSignal?: AbortSignal
      ) =>
        runUpdatePhase(
          StartupPhase.UpdateStage,
          async () => {
            await stageBinary();
            await fs.chmod(nextPath, mode);
          },
          stageSignal ? { signal: stageSignal } : {}
        );
      this.emitState({ type: UpdaterStateType.Downloading, fallback });
      const leadReached =
        source.kind === ArtifactKind.Raw
          ? undefined
          : decodeLeadReached(source.artifact.size);
      const downloadOptions = {
        partPath,
        maxBytes,
        ...(signal ? { signal } : {}),
        onProgress: (progress: DownloadProgress) => {
          this.config.onDownloadProgress?.(progress);
          if (source.kind === ArtifactKind.Raw || stagedAhead) return;
          if (!leadReached?.(progress)) return;
          stagedAhead = Updater.fitsInMemory(source).then(async (fits) => {
            if (fits) {
              await stage(
                () =>
                  Updater.decodeToNext({
                    source,
                    partPath,
                    nextPath,
                    cacheDir,
                    partComplete: partComplete.promise,
                  }),
                downloadStopped.signal
              );
            }
            return fits;
          });
          // Awaited once the download settles; a failure before then is not
          // lost.
          stagedAhead.catch(() => undefined);
        },
        onRestart: () => {
          if (!stagedAhead) return;
          discardedStage = stagedAhead;
          downloadStopped.abort();
          partComplete.reject(downloadStopped.signal.reason);
        },
      };

      const [download, expectedSha256] = await runUpdatePhase(
        StartupPhase.UpdateDownload,
        async (): Promise<[DownloadResult, string]> => {
          if (source.kind !== ArtifactKind.Raw) {
            return [
              await downloadToPart({
                url: source.artifact.url,
                ...downloadOptions,
              }),
              source.artifact.sha256,
            ];
          }
          // A failed request aborts its sibling, which would otherwise hold
          // the update lock until it settled on its own, and is the one
          // reported rather than the abort it caused.
          const sibling = new AbortController();
          const requestSignal = signal
            ? AbortSignal.any([signal, sibling.signal])
            : sibling.signal;
          let failure: { error: unknown } | undefined;
          async function abortSiblingOnFailure<T>(
            request: Promise<T>
          ): Promise<T> {
            try {
              return await request;
            } catch (error) {
              failure ??= { error };
              sibling.abort();
              throw error;
            }
          }
          const [binary, checksum] = await Promise.allSettled([
            abortSiblingOnFailure(
              downloadToPart({
                url: updateInfo.binaryUrl,
                ...downloadOptions,
                signal: requestSignal,
              })
            ),
            abortSiblingOnFailure(
              this.fetchChecksum(updateInfo.checksumUrl, requestSignal)
            ),
          ]);
          if (binary.status === 'rejected' || checksum.status === 'rejected') {
            throw failure?.error;
          }
          return [binary.value, checksum.value];
        },
        {
          endOf: ([result]) => ({
            attributes: downloadAttributes(source.kind, result),
          }),
          signal,
        }
      );

      this.emitState({ type: UpdaterStateType.Verifying });
      await runUpdatePhase(StartupPhase.UpdateVerify, async () => {
        if (download.sha256 === expectedSha256) return;
        throw new UpdateVerificationError('Checksum verification failed', {
          type: source.kind,
          checksumExpected: expectedSha256,
          checksumActual: download.sha256,
        });
      });
      partComplete.resolve();

      if (discardedStage) {
        // Its worker holds `nextPath` until it has stopped.
        await discardedStage.catch(() => undefined);
        await fs.rm(nextPath, { force: true });
      } else if (await stagedAhead) {
        return partPath;
      }
      // Memory admitted before a slow download may have gone to other
      // processes since.
      if (
        source.kind !== ArtifactKind.Raw &&
        !(await Updater.fitsInMemory(source))
      ) {
        throw new InsufficientMemoryError({ type: source.kind });
      }
      await stage(async () => {
        if (source.kind !== ArtifactKind.Raw) {
          await Updater.decodeToNext({ source, partPath, nextPath, cacheDir });
          return;
        }
        // The copy keeps the part's owner-only mode.
        await fs.copyFile(partPath, nextPath, constants.COPYFILE_EXCL);
        // The download digest covers the stream, not the part on disk, which
        // a writer outside the lock could have changed since.
        const copiedSha256 = await hashFile(nextPath);
        if (copiedSha256 !== expectedSha256) {
          throw new UpdateVerificationError(
            'Checksum verification failed for the staged binary',
            {
              type: source.kind,
              checksumExpected: expectedSha256,
              checksumActual: copiedSha256,
            }
          );
        }
      });
      return partPath;
    } catch (error) {
      downloadStopped.abort();
      partComplete.reject(downloadStopped.signal.reason);
      await stagedAhead?.catch(() => undefined);
      if (error instanceof UpdateVerificationError) {
        await fs.rm(partPath, { force: true });
      }
      throw error;
    }
  }

  /**
   * Decode `source`'s part into `nextPath` and check the decoded bytes
   * against the manifest.
   */
  private static async decodeToNext({
    source,
    partPath,
    nextPath,
    cacheDir,
    partComplete,
  }: DecodeRequest): Promise<void> {
    // Present only while a delta decodes: one left behind means the process
    // died decoding it, likely killed for memory, so the next attempt must
    // not decode it again.
    const decodingMarker =
      source.kind === ArtifactKind.Delta
        ? path.join(cacheDir, Updater.decodingMarkerName(source.artifact))
        : undefined;
    let decodedSha256: string;
    if (decodingMarker) await fs.writeFile(decodingMarker, '');
    try {
      decodedSha256 = await decodeArtifact({
        partPath,
        outputPath: nextPath,
        ...(decodingMarker ? { referencePath: process.execPath } : {}),
        maxOutputBytes: source.manifest.size,
        ...(partComplete ? { partComplete } : {}),
      });
    } finally {
      if (decodingMarker) await fs.rm(decodingMarker, { force: true });
    }
    if (decodedSha256 !== source.manifest.sha256) {
      throw new UpdateVerificationError(
        'Checksum verification failed for the decoded binary',
        {
          type: source.kind,
          checksumExpected: source.manifest.sha256,
          checksumActual: decodedSha256,
        }
      );
    }
  }

  private static decodingMarkerName(artifact: UpdateArtifact): string {
    return `${artifact.sha256}.decoding`;
  }

  /**
   * Whether decoding `source` fits in the memory free right now. A delta's
   * reference is the installed binary.
   */
  private static async fitsInMemory(source: DecodedSource): Promise<boolean> {
    const neededBytes = decodeMemoryBytes({
      ...(source.kind === ArtifactKind.Delta
        ? { referenceBytes: (await fs.stat(process.execPath)).size }
        : {}),
      maxOutputBytes: source.manifest.size,
    });
    const availableBytes = await memoryHeadroomBytes();
    if (availableBytes >= neededBytes) return true;
    logInfo('Too little free memory to decode the update artifact', {
      type: source.kind,
      threshold: neededBytes,
      budget: availableBytes,
    });
    return false;
  }

  /**
   * Reserve the memory to decode `delta` in this process, unless an earlier
   * decode of it never finished. Resolves with the release, or undefined when
   * the fallback should be installed instead.
   */
  private static async reserveDeltaDecode(
    delta: DecodedSource,
    cacheDir: string
  ): Promise<(() => void) | undefined> {
    const marker = path.join(
      cacheDir,
      Updater.decodingMarkerName(delta.artifact)
    );
    const markerExists = await fs.stat(marker).then(
      () => true,
      (error: unknown) => {
        if (getErrorCode(error) === 'ENOENT') return false;
        throw error;
      }
    );
    if (markerExists) {
      logWarn(
        'An earlier decode of this delta never finished; not decoding it again',
        { checksumExpected: delta.artifact.sha256 }
      );
      return undefined;
    }
    const { size } = await fs.stat(process.execPath);
    return await reserveDecodeMemory({
      referenceBytes: size,
      maxOutputBytes: delta.manifest.size,
    });
  }

  private partName(source: InstallSource, updateInfo: UpdateInfo): string {
    return source.kind === ArtifactKind.Raw
      ? `${droidBinaryFileName(this.platform)}-${releaseIdentifier(updateInfo.version)}.part`
      : `${source.artifact.sha256}.part`;
  }

  /**
   * Read the raw binary's checksum, retrying a connection that fails
   * (CHECKSUM_RETRIES attempts, 1 s doubling to 16 s, jittered); a refused
   * request is reported as is.
   */
  private async fetchChecksum(
    checksumUrl: string,
    signal?: AbortSignal
  ): Promise<string> {
    const transport = new TransportFailures();
    return await retry(
      async () => {
        const response = await fetch(checksumUrl, { signal }).catch(
          transport.mark
        );
        if (!response.ok) {
          throw new MetaError('Failed to download update checksum', {
            statusCode: response.status,
            statusText: response.statusText,
            url: checksumUrl,
          });
        }
        const text = await response.text().catch(transport.mark);
        return text.trim().split(/\s+/)[0] ?? '';
      },
      {
        retries: CHECKSUM_RETRIES,
        delay: 1_000,
        exponentialBackoff: true,
        maxDelay: 16_000,
        jitter: true,
        ...(signal ? { signal } : {}),
        logRetryWarnings: false,
        isRetryableError: (error) => transport.has(error) && !signal?.aborted,
        onBeforeRetry: (cause) => {
          logWarn('Update checksum download interrupted; retrying', {
            url: checksumUrl,
            cause,
          });
        },
      }
    )();
  }

  /**
   * Stage the update from the manifest or, for a release without one, the raw
   * binary. A manifest release tries the delta, then the full artifact, then
   * the raw binary, moving on whenever one fails for any reason but an abort
   * or an interrupted download. It skips the delta when that cannot be
   * decoded here, and the full when too little memory is free to decode it,
   * before it downloads or once it has. Resolves to the part file to delete
   * after the swap, or undefined when the installed binary already is this
   * release and there is nothing to swap.
   */
  private async stageUpdate(
    updateInfo: UpdateInfo,
    cacheDir: string,
    nextPath: string,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const { manifest } = updateInfo;
    const stage = (source: InstallSource, fallback: boolean) =>
      this.stageArtifact({
        source,
        fallback,
        updateInfo,
        cacheDir,
        nextPath,
        signal,
      });
    const raw: InstallSource = { kind: ArtifactKind.Raw };

    if (!manifest) {
      await sweepUpdateCacheDir(
        cacheDir,
        new Set([this.partName(raw, updateInfo)])
      );
      return await stage(raw, false);
    }

    const installedSha256 = await hashFile(process.execPath);
    if (installedSha256 === manifest.sha256) {
      logInfo('Installed binary already matches the release', {
        version: updateInfo.version.version,
      });
      return undefined;
    }
    const full: DecodedSource = {
      kind: ArtifactKind.Full,
      artifact: manifest.full,
      manifest,
    };
    const deltaArtifact = manifest.deltas[installedSha256];
    const delta: DecodedSource | undefined = deltaArtifact
      ? { kind: ArtifactKind.Delta, artifact: deltaArtifact, manifest }
      : undefined;
    await sweepUpdateCacheDir(
      cacheDir,
      new Set([
        ...[full, delta, raw].flatMap((source) =>
          source ? [this.partName(source, updateInfo)] : []
        ),
        ...(delta ? [Updater.decodingMarkerName(delta.artifact)] : []),
      ])
    );
    // Deltas expire from the CDN while old manifests still list them, a bad
    // publish can break one artifact, and a decode can find too little memory
    // once it has downloaded; the next artifact is as likely to install as
    // ever. A dropped connection is none of these: the next attempt resumes
    // this artifact's part, where the next artifact would start over.
    const stageOrNext = async (
      source: InstallSource,
      fallback: boolean,
      next: () => Promise<string>
    ): Promise<string> => {
      try {
        return await stage(source, fallback);
      } catch (error) {
        if (signal?.aborted || error instanceof DownloadInterruptedError) {
          throw error;
        }
        logWarn('Update artifact failed; installing the next one', {
          version: updateInfo.version.version,
          cause: error,
        });
        return await next();
      }
    };
    // A delta's decoding marker stops a decode the OS killed for memory from
    // running again; nothing would stop the full's, so it must fit up front.
    const stageFallback = async (fallback: boolean): Promise<string> =>
      (await Updater.fitsInMemory(full))
        ? await stageOrNext(full, fallback, () => stage(raw, true))
        : await stage(raw, fallback);
    if (!delta) return await stageFallback(false);
    const releaseDecodeMemory = await Updater.reserveDeltaDecode(
      delta,
      cacheDir
    );
    if (!releaseDecodeMemory) return await stageFallback(false);
    try {
      return await stageOrNext(delta, false, () => stageFallback(true));
    } finally {
      releaseDecodeMemory();
    }
  }

  /**
   * Run the installed executable once, detached, so the OS scans and caches it
   * before the user's next launch. Resolves once the child has started, never
   * on its exit, so a caller that exits right after (`droid update`) does not
   * take the launch down with it. The binary is already installed, so a failed
   * warm-up only logs.
   */
  private static async warmInstalledBinary(): Promise<void> {
    try {
      const worker = new Worker(WARM_WORKER_SOURCE, {
        eval: true,
        workerData: process.execPath,
      });
      // A message or error always arrives before 'exit', so 'exit' settles
      // only a worker that ended without reporting.
      const failure = await new Promise<WarmFailure | Error | null>(
        (resolve) => {
          worker.once('message', resolve);
          worker.once('error', resolve);
          worker.once('exit', () => {
            resolve(
              new MetaError('Warm-up worker exited without starting the binary')
            );
          });
        }
      );
      void worker.terminate();
      if (failure === null) return;
      if (failure instanceof Error) throw failure;
      const { message, stack, code } = failure;
      const error = new MetaError(message, { errnoCode: code });
      if (stack) error.stack = stack;
      throw error;
    } catch (error) {
      logWarn('Failed to warm installed binary', { cause: error });
    }
  }

  private emitSkippedState(version: string, reason: UpdateSkipReason): void {
    this.emitState({
      type: UpdaterStateType.Complete,
      version,
      skipped: true,
      reason,
    });
  }

  /** Only the installed binary is replaced. */
  private shouldSkipNotInstalled(updateInfo: UpdateInfo): boolean {
    if (isInstalledDroidBinary(process)) return false;
    logInfo('Skipping update - not running the installed binary', {
      currentExecutable: process.execPath,
    });
    this.emitSkippedState(
      updateInfo.version.version,
      UpdateSkipReason.NotInstalled
    );
    return true;
  }

  private shouldSkipRollback(updateInfo: UpdateInfo): boolean {
    if (!updateInfo.isRollback || !this.config.skipRollbacks) {
      return false;
    }
    logInfo('Rollback detected but rollbacks are disabled', {
      currentVersion: this.currentVersion.version,
      latestVersion: updateInfo.version.version,
    });
    this.emitSkippedState(
      updateInfo.version.version,
      UpdateSkipReason.Rollback
    );
    return true;
  }

  private async shouldSkipNotWritable(
    updateInfo: UpdateInfo
  ): Promise<boolean> {
    if (await Updater.isTargetDirectoryWritable()) {
      return false;
    }
    logInfo('Skipping update - install directory not writable', {
      directory: path.dirname(process.execPath),
      version: updateInfo.version.version,
    });
    this.emitSkippedState(
      updateInfo.version.version,
      UpdateSkipReason.NotWritable
    );
    return true;
  }

  /**
   * Install `updateInfo` under the update lock: stage the new binary next to
   * the executable, keep the running one at `<exe>.old-<pid>-<time>`, and rename the
   * new one into place. Skipped when another updater holds the lock or takes
   * it over before the swap. When the installed binary already is this
   * release, another process installed it, and only the swap is skipped: this
   * process still runs the old version.
   */
  private async runUpdateFlow({
    updateInfo,
    signal,
    warmAfterInstall,
    onPublished,
  }: PerformUpdateOptions & {
    updateInfo: UpdateInfo;
    warmAfterInstall: boolean;
  }): Promise<UpdateOutcome.Updated | UpdateOutcome.Skipped> {
    signal?.throwIfAborted();
    const version = updateInfo.version.version;

    this.emitState({ type: UpdaterStateType.UpdateAvailable, version });

    const cacheDir = this.getUpdateCacheDir();
    await fs.mkdir(cacheDir, { recursive: true });
    await setSecureDirectoryPermissions(cacheDir);
    const skipInProgress = (): UpdateOutcome.Skipped => {
      logInfo('Skipping update - another update is in progress', {
        version,
      });
      this.emitSkippedState(version, UpdateSkipReason.InProgress);
      return UpdateOutcome.Skipped;
    };
    const lock = await acquireUpdateLock(cacheDir);
    if (!lock) return skipInProgress();

    const nextPath = getNextBinaryPath();
    try {
      logInfo('Downloading update', { version });
      const partPath = await this.stageUpdate(
        updateInfo,
        cacheDir,
        nextPath,
        signal
      );
      await lock.assertHeld();
      // Last cancellation point: past it the run publishes, by the match it
      // found under a lock still held or by the swap, which mutates the binary.
      signal?.throwIfAborted();
      if (partPath === undefined) onPublished?.();
      if (partPath !== undefined) {
        this.emitState({ type: UpdaterStateType.Installing });
        await runUpdatePhase(
          StartupPhase.UpdatePreserve,
          () => preserveCurrentBinary(),
          {
            endOf: ({ result }) => ({
              // The install goes on without a preserved copy, but the phase
              // still reports that children may now spawn the new version.
              outcome:
                result === PreservedBinaryResult.Failed
                  ? StartupOperationOutcome.Error
                  : StartupOperationOutcome.Success,
              attributes: {
                [SpanAttribute.FACTORY_UPDATE_PRESERVE_RESULT]: result,
              },
            }),
          }
        );
        await runUpdatePhase(StartupPhase.UpdateSwap, async () => {
          await replaceCurrentBinary(nextPath, this.platform);
          onPublished?.();
        });
        await fs.rm(partPath, { force: true }).catch((error: unknown) => {
          logWarn('Failed to delete the installed update part', {
            path: partPath,
            cause: error,
          });
        });
      }
    } catch (error) {
      if (error instanceof UpdateLockLostError) return skipInProgress();
      if (signal?.aborted && isAbortError(error)) throw error;
      // An updater that reclaimed the lock deletes the part it installed, so
      // losing the lock mid-stage surfaces as a failure on the missing file.
      const lockLost = await lock.assertHeld().then(
        () => false,
        (lockError: unknown) => lockError instanceof UpdateLockLostError
      );
      if (lockLost) return skipInProgress();
      throw error;
    } finally {
      // A staged binary another process still holds open (an antivirus
      // scanner) is swept by a later startup; failing to delete it must not
      // replace the install's outcome.
      await fs.rm(nextPath, { force: true }).catch((error: unknown) => {
        logWarn('Failed to delete the staged binary', {
          path: nextPath,
          cause: error,
        });
      });
      await lock.release();
    }

    if (warmAfterInstall) {
      await Updater.warmInstalledBinary();
    }

    this.emitState({
      type: UpdaterStateType.Complete,
      version,
      skipped: false,
    });
    logInfo('Update completed successfully', {
      currentVersion: this.currentVersion.version,
      latestVersion: version,
      platform: this.platform,
    });
    return UpdateOutcome.Updated;
  }

  private emitErrorState(error: unknown): void {
    this.emitState({
      type: UpdaterStateType.Error,
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }

  /**
   * Classifies a failed run as Cancelled when its caller aborted it. Only
   * aborts we requested count: a genuine network failure with an
   * "aborted"-shaped message must stay an Error. The staged binary and the
   * update lock are already released by the install flow; the partial
   * download stays on disk for the next attempt to resume.
   */
  private settleCancelledUpdate(
    error: unknown,
    signal: AbortSignal | undefined,
    latestVersion: string | undefined
  ): UpdateOutcome.Cancelled | undefined {
    if (!signal?.aborted || !isAbortError(error)) return undefined;
    logInfo('Update cancelled', {
      currentVersion: this.currentVersion.version,
      latestVersion,
      platform: this.platform,
    });
    return UpdateOutcome.Cancelled;
  }

  /**
   * Download and install an update. Restarting onto it is the caller's call.
   *
   * @param updateInfo - Update information from checkForUpdates() or resolveUpdate()
   * @param options.warmAfterInstall - Whether to start the installed binary once in the background (default: true)
   * @param options.signal - Cancels the run in any state before the binary is replaced
   * @returns The outcome of the update process
   */
  async performUpdate(
    updateInfo: UpdateInfo,
    options?: PerformUpdateOptions
  ): Promise<UpdateOutcome> {
    const { signal, warmAfterInstall = true } = options ?? {};

    try {
      signal?.throwIfAborted();

      if (
        this.shouldSkipNotInstalled(updateInfo) ||
        this.shouldSkipRollback(updateInfo) ||
        (await this.shouldSkipNotWritable(updateInfo))
      ) {
        return UpdateOutcome.Skipped;
      }

      return await this.runUpdateFlow({
        ...options,
        updateInfo,
        warmAfterInstall,
      });
    } catch (error) {
      const cancelled = this.settleCancelledUpdate(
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
}
