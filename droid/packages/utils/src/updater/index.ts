import { FactoryBinaryName } from '@factory/common/cli';
import { UpdatePlatform } from '@factory/common/updater/enums';

import type { UpdateArch } from '@factory/common/updater';

/** The Linux release tarball the desktop publisher builds and its updater fetches. */
export function linuxTarballName(
  executableName: string,
  version: string,
  arch: string
): string {
  return `${executableName}-${version}-linux-${arch}.tar.gz`;
}

/** Factory's own Droid release bucket for a deployment tier. */
export function getFactoryDownloadsBucket(isProductionTier: boolean): string {
  return `${isProductionTier ? '' : 'dev-'}downloads.factory.ai`;
}

/** The release platform for a Node `process.platform`, unless Droid ships none there. */
export function getUpdatePlatform(
  nodePlatform: string
): UpdatePlatform | undefined {
  switch (nodePlatform) {
    case 'darwin':
      return UpdatePlatform.Darwin;
    case 'linux':
      return UpdatePlatform.Linux;
    case 'win32':
      return UpdatePlatform.Windows;
    default:
      return undefined;
  }
}

/** The file name of Droid's release artifact for `platform`, which it is installed under. */
export function droidBinaryFileName(platform: UpdatePlatform): string {
  return platform === UpdatePlatform.Windows
    ? `${FactoryBinaryName.Droid}.exe`
    : FactoryBinaryName.Droid;
}

/**
 * Whether a process runs Droid's installed binary. A development runtime
 * (bun) does not, nor does the copy an install keeps for its in-flight
 * children (`<exe>.old-<pid>-<suffix>`), which those children run as.
 */
export function isInstalledDroidBinary({
  execPath,
  platform,
}: {
  execPath: string;
  platform: string;
}): boolean {
  const updatePlatform = getUpdatePlatform(platform);
  if (updatePlatform === undefined) return false;
  // The file name as `path.win32` or `path.posix` reads it: a backslash
  // separates only on Windows, and POSIX allows one in a file name. This
  // package also runs in the browser, so it does not import `node:path`.
  const fileName = execPath
    .split(updatePlatform === UpdatePlatform.Windows ? /[\\/]/ : '/')
    .at(-1);
  return fileName === droidBinaryFileName(updatePlatform);
}

/**
 * Droid release directory and artifact paths relative to its S3 prefix or
 * download base URL. Hosted and Prem download planners share this layout.
 */
export function getBinaryReleaseArtifactPaths({
  version,
  platform,
  arch,
}: {
  version: string;
  platform: UpdatePlatform;
  arch: UpdateArch;
}): { releasePath: string; binaryPath: string; checksumPath: string } {
  const binaryFileName = droidBinaryFileName(platform);
  const releasePath = `releases/${version}/${platform}/${arch}`;
  return {
    releasePath,
    binaryPath: `${releasePath}/${binaryFileName}`,
    checksumPath: `${releasePath}/${binaryFileName}.sha256`,
  };
}
