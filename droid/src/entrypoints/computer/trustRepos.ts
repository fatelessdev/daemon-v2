import { trustProvisionedRepos } from '@factory/daemon-core/folder-trust';
import { logException } from '@factory/logging';

import { exitWithCode } from '@/utils/exitWithCode';

/**
 * Trust the repos a managed computer's provisioning cloned, and record it so
 * the daemon's one-time catch-up does not trust them again. Directories that
 * are not a repo root (for example a clone that failed) are skipped, so the
 * caller can pass every provisioned directory. Output is machine-readable.
 */
export async function runTrustReposAction(dirs: string[]): Promise<void> {
  try {
    const trustedRoots = await trustProvisionedRepos(dirs);
    process.stdout.write(
      `${JSON.stringify({ requested: dirs.length, trusted: trustedRoots.length })}\n`
    );
    return exitWithCode(0);
  } catch (error) {
    logException(error, 'Failed to trust provisioned repositories');
    process.stderr.write('Failed to trust provisioned repositories\n');
    return exitWithCode(1);
  }
}
