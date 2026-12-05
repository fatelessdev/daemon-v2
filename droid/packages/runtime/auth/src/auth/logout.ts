/**
 * Logout - clear stored credentials.
 */

import { getCredentialsStorage } from '../credentials/CredentialsStorage';
import { clearUserCache } from './common/cache';
import { getRuntimePremStore, logoutPremCredentials } from './prem/client';
import { getCustomerPremOrigin } from './prem/config';
import {
  hasConfiguredTokenSourceSync,
  readsCustomerDeploymentRecord,
} from './source';

import type { RuntimeAuthConfig } from './common/types';

/**
 * Clear the Factory credential file selected by `CredentialsStorage.clear`,
 * or the customer deployment's record. Unselected files are not deleted.
 * For Factory credentials the in-memory user cache is cleared with it.
 *
 * WARNING: Only call this for explicit user sign-out actions, not on errors.
 *
 * Note: This does not revoke Factory tokens on the server side.
 *
 * `onCredentialsRemoved` runs inside the credential lock, after the removal
 * completed and before the lock is released: in the same synchronous step
 * as the removal for Factory credentials, after the awaited write of the
 * cleared record for a customer deployment. A completed removal that found
 * nothing to delete runs it too; a removal that failed does not. What must
 * follow the removal belongs in the callback and not after this promise,
 * because releasing the lock can still stall the promise with the login
 * already removed. A callback that throws supplies this promise's error.
 *
 * The callback is told whether the removal left no credential, read under
 * the same lock: false while any token source stays configured, readable
 * or not.
 */
export async function logout(
  config: RuntimeAuthConfig,
  onCredentialsRemoved?: (leftNoCredential: boolean) => undefined
): Promise<void> {
  if (getCustomerPremOrigin(config)) {
    const prem = getRuntimePremStore(config);
    // The selected deployment counts as a configured source with its record
    // cleared, so none is left when the credential read reaches that record.
    await logoutPremCredentials(prem.store, prem.config, () =>
      onCredentialsRemoved?.(readsCustomerDeploymentRecord(config))
    );
    return;
  }
  const storage = getCredentialsStorage({
    disableKeyring: config.disableKeyring,
  });
  await storage.clear(() => {
    clearUserCache();
    onCredentialsRemoved?.(!hasConfiguredTokenSourceSync(config));
  });
}
