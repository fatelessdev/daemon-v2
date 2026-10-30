import { WorktreeProfileTrustError } from './errors';
import { getDaemonFolderTrust } from '../../../utils/folder-trust';

import type { DaemonFolderTrust } from '../../../utils/folder-trust';
import type { WorktreeSetupProfileFile } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * Guard that a profile is allowed to execute against `repoRoot`.
 *
 * Repository-sourced profiles run shell that was committed to the repo, so
 * they may only execute once the user has trusted the repository folder.
 * Local (user-authored) profiles are always allowed. Throws
 * WorktreeProfileTrustError when a repository profile targets an untrusted
 * repo root.
 *
 * Call this before executing a profile's setup or cleanup script. The
 * `folderTrust` parameter exists for tests; production callers use the shared
 * daemon folder-trust instance.
 */
export async function assertProfileExecutionAllowed(
  profile: WorktreeSetupProfileFile,
  repoRoot: string,
  folderTrust: DaemonFolderTrust = getDaemonFolderTrust()
): Promise<void> {
  if (profile.source !== 'repository') {
    return;
  }
  const { isTrusted } = await folderTrust.checkFolderTrust(repoRoot);
  if (!isTrusted) {
    throw new WorktreeProfileTrustError(repoRoot);
  }
}
