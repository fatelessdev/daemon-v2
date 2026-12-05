export enum UpdatePlatform {
  Darwin = 'darwin',
  Linux = 'linux',
  Windows = 'windows',
}

/** How a desktop update that finished downloading gets installed. */
export enum DesktopUpdateInstallMode {
  /** The user clicked Update; the app restarts once the download finishes. */
  RestartWhenDownloaded = 'restart-when-downloaded',
  /** Automatic updates download it, and any restart applies it (Squirrel.Mac). */
  AnyRestart = 'any-restart',
}

/**
 * Public `code` of a download-plan 503 that means the deployment has no
 * release to serve yet, as opposed to a storage or release-integrity failure.
 */
export enum BinaryReleaseUnavailableCode {
  DownloadsUnconfigured = 'binary_downloads_unconfigured',
  ReleaseUnpublished = 'binary_release_unpublished',
}

export enum UpdateArch {
  X64 = 'x64',
  Arm64 = 'arm64',
  X64Baseline = 'x64-baseline',
}
