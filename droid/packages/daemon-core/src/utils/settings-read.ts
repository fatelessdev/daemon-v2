import { logWarn } from '@factory/logging';
import {
  OrgPolicyAuthority,
  type SettingsManager,
} from '@factory/runtime/settings';
import { withTimeout } from '@factory/utils/function';

// A slow managed-settings endpoint must not hold a policy gate; the load keeps
// running and a later read sees its result.
const FIRST_ORG_LOAD_WAIT_MS = 2_000;

/**
 * Prepare a daemon settings read: re-read local settings from disk, since the
 * CLI (a separate process) may have written them, and re-pull a stale org
 * policy snapshot. Deliberately not refresh(): that also tears down the folder
 * watchers, drops the org-settings and dynamic-config caches (a
 * managed-settings fetch per read), and emits the global settings-changed
 * event meant for plugin install/uninstall.
 *
 * A daemon outlives many org admin edits (custom models, session defaults,
 * missionPolicy, cloudSessionSync), so a read re-pulls a stale snapshot in
 * the background and serves the one in hand: an admin edit costs one stale
 * answer per max-age window, never a managed-settings round trip on the read.
 * A manager with no finished org load (every cwd-scoped manager, and the
 * daemon-wide one right after startup) starts nothing here: its own first
 * load serves the disk snapshot. `awaitFirstOrgLoad` is for policy gates that
 * should not rule on that disk snapshot while the network can still answer.
 * `skipOrgRefresh` re-reads only the disk, for a read that needs no fresh org
 * policy, such as the worktree defaults that session lists read; it wins over
 * `awaitFirstOrgLoad`.
 */
export async function refreshDaemonSettingsRead(
  settingsManager: SettingsManager,
  {
    awaitFirstOrgLoad = false,
    skipOrgRefresh = false,
  }: { awaitFirstOrgLoad?: boolean; skipOrgRefresh?: boolean } = {}
): Promise<void> {
  settingsManager.invalidateResolvedCache();
  if (skipOrgRefresh) return;
  const firstLoadPending =
    settingsManager.getOrgAuthoritySnapshot().authority ===
    OrgPolicyAuthority.Pending;
  if (firstLoadPending && !awaitFirstOrgLoad) return;
  const orgRefresh = settingsManager.ensureFreshOrgSettings();
  if (!firstLoadPending) {
    orgRefresh.catch((error: unknown) => {
      logWarn('[Daemon] Background org settings re-pull failed', {
        cause: error,
      });
    });
    return;
  }
  try {
    await withTimeout(orgRefresh, FIRST_ORG_LOAD_WAIT_MS);
  } catch (error) {
    logWarn(
      '[Daemon] First org settings load did not finish; serving the disk snapshot',
      { cause: error, timeout: FIRST_ORG_LOAD_WAIT_MS }
    );
  }
}
