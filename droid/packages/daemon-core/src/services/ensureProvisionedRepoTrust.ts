import { existsSync } from 'fs';

import {
  BackendRoute,
  type BackendOperation,
} from '@factory/common/api/backend';
import {
  ComputerSchema,
  ComputerStatus,
} from '@factory/common/api/v0/computers';
import { logException, logInfo } from '@factory/logging';

import {
  getDaemonFolderTrust,
  getProvisionedRepoTrustMarkerPath,
  recordProvisionedRepoTrust,
} from '../utils/folder-trust';

import type { DaemonFolderTrust } from '../utils/folder-trust';
import type { Computer } from '@factory/common/api/v0/computers';

interface ApiGetClient {
  requestRoute: (operation: BackendOperation) => Promise<{ data: unknown }>;
}

const ProvisionedReposSchema = ComputerSchema.pick({
  clonedRepoDirectories: true,
  status: true,
});

async function fetchProvisionedRepos(
  apiClient: ApiGetClient,
  computerId: string
): Promise<Pick<Computer, 'clonedRepoDirectories' | 'status'> | null> {
  try {
    const response = await apiClient.requestRoute({
      route: BackendRoute.GetComputer,
      params: { computerId },
    });
    return ProvisionedReposSchema.parse(response.data);
  } catch (error) {
    logException(
      error,
      'Failed to fetch the computer record for provisioned repo trust'
    );
    return null;
  }
}

/**
 * Trust the repos a managed computer cloned during provisioning, for
 * computers whose clone step did not (provisioned before it existed, or
 * running a droid that predated `droid computer trust-repos`). Reads the
 * computer's own record and trusts each recorded clone directory that is a
 * git repo root.
 *
 * The clone step and this catch-up record their trust in the same marker, so
 * the repos are trusted at most once per computer and a trust entry the user
 * later removes stays removed. The catch-up gets a single attempt: it writes
 * the marker before trusting, and also when the record fetch fails, so a
 * failure is logged and not repeated on later starts. If the marker cannot be
 * written, nothing is trusted.
 *
 * The daemon starts before provisioning clones the repos, so while the record
 * is still provisioning nothing is recorded and a later start tries again.
 * The marker is never removed here: the clone step may write it meanwhile.
 * The computer only leaves provisioning after the clone step, so a later
 * start finds the clone step's marker, or the clones when the provisioning
 * backend or droid predates the clone-step trust.
 *
 * Gated by the caller on `MachineType.Computer`; never blocks daemon startup.
 */
export async function ensureProvisionedRepoTrust({
  computerId,
  apiClient,
  folderTrust = getDaemonFolderTrust(),
  markerPath = getProvisionedRepoTrustMarkerPath(),
}: {
  computerId: string;
  apiClient: ApiGetClient;
  folderTrust?: DaemonFolderTrust;
  markerPath?: string;
}): Promise<void> {
  if (existsSync(markerPath)) return;
  const record = await fetchProvisionedRepos(apiClient, computerId);
  if (record?.status === ComputerStatus.Provisioning) {
    logInfo('Deferred provisioned repo trust until provisioning completes');
    return;
  }

  try {
    await recordProvisionedRepoTrust(markerPath);
  } catch (error) {
    logException(error, 'Failed to record the provisioned repo trust catch-up');
    return;
  }
  if (!record) return;

  try {
    const trustedRoots = await folderTrust.trustRepositoryRoots(
      record.clonedRepoDirectories ?? []
    );
    logInfo('Ensured provisioned repo trust', { count: trustedRoots.length });
  } catch (error) {
    logException(error, 'Failed to ensure provisioned repo trust');
  }
}
